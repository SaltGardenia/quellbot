/**
 * Installation accounts and their settings: model and runner credentials,
 * triggers, budgets and per-repository overrides. An installation account is
 * the GitHub user or organisation the App is installed on, keyed by its login
 * lowercased; everyone who may manage it shares the same settings.
 *
 * Rows live behind a TenantRepository (Postgres, or memory in tests and
 * development). Reads are answered from a copy loaded at boot, so the many
 * places that ask "which lane, which model, which runner" stay synchronous.
 * Every write goes to the repository FIRST and is awaited: the copy only
 * changes once the change is stored, and a failed write rejects to the
 * caller instead of being logged and lost. Credentials are stored encrypted
 * (AES-256-GCM); the plaintext exists only transiently, in the runner a run
 * is handed to.
 */
import { encryptSecret, decryptSecret } from '../shared/crypto.ts';
import { defaultEffort, defaultModel } from '../lanes/model-catalog.ts';
import type { CredentialKind } from '../domain/types.ts';
import type {
  Account,
  AccountTriggers,
  CodexCredential,
  FlyConfig,
  RepoSettings,
  StoredCredential,
  TenantRepository,
} from '../ports/index.ts';
import { MemoryTenantRepository } from '../adapters/memory/tenant.ts';

export type { Account, AccountTriggers, FlyConfig, RepoSettings, StoredCredential, TriggerOverride } from '../ports/index.ts';

export const DEFAULT_ACCOUNT_TRIGGERS: AccountTriggers = {
  slugOn: true,
  slugs: ['quell:', 'build:', 'fix:'],
  autoBuild: true,
  labelingOn: true,
};

export class TenantStore {
  private readonly accounts = new Map<string, Account>();
  private readonly accountCred = new Map<string, StoredCredential>();
  // Codex-lane credential, kept apart from the claude-lane one.
  private readonly accountCodexCred = new Map<string, CodexCredential>();
  private readonly accountFly = new Map<string, FlyConfig>();
  private readonly accountTriggers = new Map<string, AccountTriggers>();
  private readonly repoSettings = new Map<string, RepoSettings>(); // key: owner/repo
  private readonly installations = new Map<number, string>(); // installationId -> accountLogin
  /** The tail of the writes queued per account or repository, see `serial`. */
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly encKey: string;
  private readonly repo: TenantRepository;
  private readonly now: () => Date;

  /**
   * `repo` is where rows are stored; without one the store keeps them in
   * memory (tests, development).
   *
   * `now` (optional) is the clock createdAt is stamped from. It matters because
   * a caller running on a fixed clock (a test world, a replay) would otherwise
   * mint accounts at the host's wall time and place them outside its own
   * reporting windows.
   */
  constructor(encKey: string, repo: TenantRepository = new MemoryTenantRepository(), now: () => Date = () => new Date()) {
    this.encKey = encKey;
    this.repo = repo;
    this.now = now;
  }

  /** Read every stored row into the copy reads are answered from. */
  async load(): Promise<void> {
    const rows = await this.repo.load();
    this.accounts.clear();
    this.accountCred.clear();
    this.accountCodexCred.clear();
    this.accountFly.clear();
    this.accountTriggers.clear();
    this.repoSettings.clear();
    this.installations.clear();
    for (const a of rows.accounts) this.accounts.set(a.login.toLowerCase(), a);
    for (const i of rows.installations) this.installations.set(i.installationId, i.accountLogin.toLowerCase());
    for (const c of rows.credentials) this.accountCred.set(c.login.toLowerCase(), c.credential);
    for (const c of rows.codexCredentials) this.accountCodexCred.set(c.login.toLowerCase(), c.credential);
    for (const f of rows.fly) this.accountFly.set(f.login.toLowerCase(), f.fly);
    for (const t of rows.triggers) this.accountTriggers.set(t.login.toLowerCase(), t.triggers);
    for (const r of rows.repos) this.repoSettings.set(r.repo.toLowerCase(), r.settings);
  }

  /**
   * Run read-modify-write steps on one key one at a time. Two console
   * requests saving different fields of one account would otherwise both
   * start from the same copy, and the second save would undo the first.
   */
  private serial<T>(key: string, step: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(key) ?? Promise.resolve();
    const run = prev.then(step, step);
    const tail = run.catch(() => {});
    this.queues.set(key, tail);
    void tail.then(() => {
      if (this.queues.get(key) === tail) this.queues.delete(key);
    });
    return run;
  }

  /** Change an account's settings row: build the next row, store it, then adopt it. */
  private updateAccount(login: string, change: (a: Account) => void): Promise<Account> {
    const key = login.toLowerCase();
    return this.serial(`account:${key}`, async () => {
      const cur = this.accounts.get(key);
      const next: Account = cur ? { ...cur } : { login: key, createdAt: this.now() };
      change(next);
      await this.repo.saveAccount(next);
      this.accounts.set(key, next);
      return next;
    });
  }

  // --- installation accounts (created when the console or a webhook first meets one) ---
  async ensureAccount(login: string, opts: { email?: string } = {}): Promise<Account> {
    const existing = this.accounts.get(login.toLowerCase());
    if (existing && (!opts.email || existing.email === opts.email)) return existing;
    return this.updateAccount(login, (a) => {
      if (opts.email) a.email = opts.email;
    });
  }
  getAccount(login: string): Account | undefined {
    return this.accounts.get(login.toLowerCase());
  }

  // --- installation ownership ---
  async linkInstallation(installationId: number, accountLogin: string): Promise<void> {
    const key = accountLogin.toLowerCase();
    // Called on every webhook delivery, so an unchanged link writes nothing.
    if (this.installations.get(installationId) === key) return;
    await this.repo.linkInstallation(installationId, key);
    this.installations.set(installationId, key);
  }
  accountForInstallation(installationId: number): string | undefined {
    return this.installations.get(installationId);
  }
  /**
   * Every installation an account owns. The inverse of accountForInstallation,
   * and the only way a console query learns which rows of the run ledger belong
   * to the account it shows: it turns "does this run belong to me" into a
   * WHERE clause the database can answer, without changing who owns what.
   */
  installationsForAccount(accountLogin: string): number[] {
    const key = accountLogin.toLowerCase();
    const out: number[] = [];
    for (const [id, login] of this.installations) if (login === key) out.push(id);
    return out;
  }

  // --- account credential ---
  async setAccountCredential(login: string, kind: CredentialKind, plaintext: string): Promise<void> {
    const key = login.toLowerCase();
    const c = this.wrap(kind, plaintext);
    await this.repo.saveCredential(key, c);
    this.accountCred.set(key, c);
  }
  async clearAccountCredential(login: string): Promise<void> {
    const key = login.toLowerCase();
    await this.repo.saveCredential(key, null);
    this.accountCred.delete(key);
  }
  /** The account's Claude credential without its secret; `updatedAt` is when it was verified and saved. */
  accountCredentialInfo(login: string): { kind: CredentialKind; lastFour: string; updatedAt: Date } | null {
    const c = this.accountCred.get(login.toLowerCase());
    return c ? { kind: c.kind, lastFour: c.lastFour, updatedAt: c.updatedAt } : null;
  }

  // --- codex-lane credential (peer of the claude-lane account credential) ---
  async setCodexCredential(login: string, kind: string, plaintext: string): Promise<void> {
    const key = login.toLowerCase();
    // Reconnecting clears any permanent-rejection latch: this is a brand new
    // chain, so past invalid_grant results say nothing about it.
    const c: CodexCredential = {
      kind,
      ciphertext: encryptSecret(plaintext, this.encKey),
      lastFour: '…' + plaintext.slice(-4),
      updatedAt: this.now(),
    };
    await this.serial(`codex:${key}`, async () => {
      await this.repo.saveCodexCredential(key, c);
      this.accountCodexCred.set(key, c);
    });
  }
  async clearCodexCredential(login: string): Promise<void> {
    const key = login.toLowerCase();
    await this.serial(`codex:${key}`, async () => {
      await this.repo.saveCodexCredential(key, null);
      this.accountCodexCred.delete(key);
    });
  }
  /** The account's Codex credential without its secret; `updatedAt` is when OpenAI last accepted it. */
  accountCodexCredentialInfo(login: string): { kind: string; lastFour: string; updatedAt: Date } | null {
    const c = this.accountCodexCred.get(login.toLowerCase());
    return c ? { kind: c.kind, lastFour: c.lastFour, updatedAt: c.updatedAt } : null;
  }
  /** Decrypt the account's codex credential for a run (account-level only for now). */
  resolveCodexCredential(login: string | undefined): { secret: string; kind: string } | null {
    if (!login) return null;
    const c = this.accountCodexCred.get(login.toLowerCase());
    if (!c) return null;
    const s = decryptSecret(c.ciphertext, this.encKey);
    return s ? { secret: s, kind: c.kind } : null;
  }

  /**
   * Store a rotated codex chain, but ONLY if the stored secret is still the
   * one the caller started from (compare-and-swap). A refresh token rotates per
   * use, so a blind write could clobber a newer chain another dispatch, or
   * another instance, just obtained and strand the account. The check and the
   * write are one atomic step in the repository. Resolves false when someone
   * else refreshed first; the copy then holds their newer chain, so the
   * caller's next read sees it.
   */
  async updateCodexSecretIfUnchanged(login: string, expectedSecret: string, nextSecret: string): Promise<boolean> {
    const key = login.toLowerCase();
    return this.serial(`codex:${key}`, async () => {
      const r = await this.repo.swapCodexCredential(
        key,
        (stored) => decryptSecret(stored.ciphertext, this.encKey) === expectedSecret,
        // A successful refresh clears any stale rejection latch.
        (stored) => ({
          kind: stored.kind,
          ciphertext: encryptSecret(nextSecret, this.encKey),
          lastFour: '…' + nextSecret.slice(-4),
          refreshedAt: this.now(),
          updatedAt: this.now(),
        }),
      );
      if (r.stored) this.accountCodexCred.set(key, r.stored);
      else this.accountCodexCred.delete(key);
      return r.swapped;
    });
  }

  /**
   * Latch a permanent refresh rejection. The refresh token rotates per use, so
   * an invalid_grant can never succeed later: recording it stops us retrying on
   * every run and lets the UI say "reconnect" instead of failing silently.
   */
  async markCodexRejected(login: string): Promise<void> {
    const key = login.toLowerCase();
    await this.serial(`codex:${key}`, async () => {
      const c = this.accountCodexCred.get(key);
      if (!c) return;
      const at = this.now();
      await this.repo.markCodexRejected(key, at);
      this.accountCodexCred.set(key, { ...c, rejectedAt: at });
    });
  }

  /** Whether the codex chain is latched as permanently rejected (needs reconnect). */
  codexRejectedAt(login: string | undefined): Date | null {
    if (!login) return null;
    return this.accountCodexCred.get(login.toLowerCase())?.rejectedAt ?? null;
  }

  // --- lane selection ---
  /** The lane a run uses: repo override -> account default -> claude. */
  getLane(login: string | undefined, repoFullName: string): 'claude' | 'codex' {
    const repo = this.repoSettings.get(repoFullName.toLowerCase())?.lane;
    if (repo === 'codex' || repo === 'claude') return repo;
    return (login ? this.accounts.get(login.toLowerCase())?.defaultLane : undefined) === 'codex' ? 'codex' : 'claude';
  }
  async setDefaultLane(login: string, lane: 'claude' | 'codex'): Promise<void> {
    await this.updateAccount(login, (a) => {
      a.defaultLane = lane;
    });
  }
  async setCodexDefaults(login: string, model: string | null, effort: string | null): Promise<void> {
    await this.updateAccount(login, (a) => {
      if (model) a.codexModel = model;
      else delete a.codexModel;
      if (effort) a.codexEffort = effort;
      else delete a.codexEffort;
    });
  }
  /**
   * Model id for a lane: repo override -> account per-lane default -> the
   * deployment default from the model catalog ('' on codex = let codex pick).
   *
   * Each lane reads only ITS OWN saved model, at both levels. A model chosen
   * for one lane is never offered to the other, so switching lanes can never
   * hand a Claude id to codex (or the reverse), which `codex -m` rejects.
   */
  resolveLaneModel(
    login: string | undefined,
    repoFullName: string,
    lane: 'claude' | 'codex',
    platformDefault = defaultModel('claude'),
  ): string {
    const a = login ? this.accounts.get(login.toLowerCase()) : undefined;
    const repo = this.repoSettings.get(repoFullName.toLowerCase());
    return lane === 'codex'
      ? (repo?.codexModel ?? a?.codexModel ?? defaultModel('codex'))
      : (repo?.model ?? a?.defaultModel ?? platformDefault);
  }
  /** Codex reasoning effort: repo override -> account default -> deployment default. */
  resolveCodexEffort(login: string | undefined, repoFullName: string): string {
    const repo = this.repoSettings.get(repoFullName.toLowerCase())?.effort;
    return repo ?? (login ? this.accounts.get(login.toLowerCase())?.codexEffort : undefined) ?? defaultEffort();
  }

  // --- account Fly.io connection ---
  async setAccountFly(login: string, apiToken: string, app: string, image: string): Promise<void> {
    const key = login.toLowerCase();
    const f: FlyConfig = { apiTokenCiphertext: encryptSecret(apiToken, this.encKey), app, image, lastFour: '…' + apiToken.slice(-4) };
    await this.repo.saveFly(key, f);
    this.accountFly.set(key, f);
  }
  async clearAccountFly(login: string): Promise<void> {
    const key = login.toLowerCase();
    await this.repo.saveFly(key, null);
    this.accountFly.delete(key);
  }
  accountFlyInfo(login: string): { app: string; image: string; lastFour: string } | null {
    const f = this.accountFly.get(login.toLowerCase());
    return f ? { app: f.app, image: f.image, lastFour: f.lastFour } : null;
  }

  /** Resolve the Fly config for a run: repo override -> account -> null. */
  resolveFly(accountLogin: string | undefined, repoFullName: string): { apiToken: string; app: string; image: string } | null {
    const repo = this.repoSettings.get(repoFullName.toLowerCase())?.fly;
    const acct = accountLogin ? this.accountFly.get(accountLogin.toLowerCase()) : undefined;
    const f = repo ?? acct;
    if (!f) return null;
    const apiToken = decryptSecret(f.apiTokenCiphertext, this.encKey);
    return apiToken ? { apiToken, app: f.app, image: f.image } : null;
  }

  // --- per-repo settings ---
  getRepoSettings(repoFullName: string): RepoSettings {
    return this.repoSettings.get(repoFullName.toLowerCase()) ?? {};
  }
  /** A repo is enabled unless it has an explicit `enabled=false` override. */
  isRepoEnabled(repoFullName: string): boolean {
    return this.repoSettings.get(repoFullName.toLowerCase())?.enabled !== false;
  }
  /** All repos an account has configured (for the dashboard list). */
  listRepoSettingsForAccount(login: string): Array<{ repo: string; settings: RepoSettings }> {
    const key = login.toLowerCase();
    return [...this.repoSettings.entries()]
      .filter(([, s]) => s.accountLogin?.toLowerCase() === key)
      .map(([repo, settings]) => ({ repo, settings }));
  }
  async setRepoSettings(repoFullName: string, patch: Partial<RepoSettings>): Promise<void> {
    const key = repoFullName.toLowerCase();
    await this.serial(`repo:${key}`, async () => {
      const cur = this.repoSettings.get(key) ?? {};
      // The stored row keeps the account it was first saved for when a patch names none.
      const next: RepoSettings = {
        ...cur,
        ...patch,
        ...(patch.accountLogin || !cur.accountLogin ? {} : { accountLogin: cur.accountLogin }),
      };
      await this.repo.saveRepoSettings(key, next);
      this.repoSettings.set(key, next);
    });
  }

  // --- account-level trigger defaults (with on/off switches) ---
  getAccountTriggers(login: string): AccountTriggers {
    return this.accountTriggers.get(login.toLowerCase()) ?? { ...DEFAULT_ACCOUNT_TRIGGERS };
  }
  async setAccountTriggers(login: string, t: AccountTriggers): Promise<void> {
    const key = login.toLowerCase();
    await this.repo.saveTriggers(key, t);
    this.accountTriggers.set(key, t);
  }

  /**
   * Resolved slug triggers for a repo: repo override -> account default ->
   * deployment default. `slugTriggerEnabled` is the account's master switch;
   * a repo can change WHICH slugs fire, not whether the account allows them.
   */
  resolveTriggers(
    accountLogin: string | undefined,
    repoFullName: string,
    defaults: { slugs: readonly string[] },
  ): { slugs: string[]; slugTriggerEnabled: boolean } {
    const at = accountLogin ? this.accountTriggers.get(accountLogin.toLowerCase()) : undefined;
    const repo = this.repoSettings.get(repoFullName.toLowerCase())?.trigger;
    return {
      slugs: repo?.slugs ?? at?.slugs ?? [...defaults.slugs],
      slugTriggerEnabled: at?.slugOn ?? true,
    };
  }

  /**
   * Whether a posted plan is implemented straight away.
   *
   * When false, quellbot posts the plan and stops until someone replies
   * `/build`. The repo override wins over the account default in BOTH
   * directions, so a team can make every repo wait and exempt one, or the
   * reverse. Defaults to true: the pull request is already the human gate, so
   * a second one at the issue is opt-in rather than imposed.
   */
  autoBuildEnabled(accountLogin: string | undefined, repoFullName: string): boolean {
    const repo = this.repoSettings.get(repoFullName.toLowerCase())?.autoBuild;
    if (repo !== undefined) return repo;
    const at = accountLogin ? this.accountTriggers.get(accountLogin.toLowerCase()) : undefined;
    return at?.autoBuild ?? true;
  }

  /** Whether to apply triage labels when an issue opens. */
  labelingEnabled(accountLogin: string | undefined): boolean {
    const at = accountLogin ? this.accountTriggers.get(accountLogin.toLowerCase()) : undefined;
    return at?.labelingOn ?? true;
  }

  // --- model selection ---
  getAccountModel(login: string): string | undefined {
    return this.accounts.get(login.toLowerCase())?.defaultModel;
  }
  async setAccountModel(login: string, model: string | null): Promise<void> {
    await this.updateAccount(login, (a) => {
      if (model) a.defaultModel = model;
      else delete a.defaultModel;
    });
  }
  // --- PR review settings ---
  getPrReview(login: string): { on: boolean; maxAdds: number } {
    const a = this.accounts.get(login.toLowerCase());
    return { on: a?.prReviewOn ?? true, maxAdds: a?.prReviewMaxAdds ?? 7000 };
  }
  async setPrReview(login: string, on: boolean, maxAdds: number): Promise<void> {
    await this.updateAccount(login, (a) => {
      a.prReviewOn = on;
      a.prReviewMaxAdds = maxAdds;
    });
  }
  getCiTriage(login: string): { on: boolean } {
    return { on: this.accounts.get(login.toLowerCase())?.ciTriageOn ?? true };
  }
  async setCiTriage(login: string, on: boolean): Promise<void> {
    await this.updateAccount(login, (a) => {
      a.ciTriageOn = on;
    });
  }
  /** Resolve the account's budget: the account value if set, else the deployment
   * default. The monthly cap is the one figure an account owns. The per-run
   * bound is deliberately NOT here: it is a deployment safety limit, not a
   * setting, so nobody has to size a ceiling for a single run. maxCalls is
   * currently a deployment-level ceiling, so a per-account value is not yet
   * enforced; the column is kept for when runners enforce a per-run bound. */
  getBudget(
    login: string,
    defaults: { monthlyCapCents: number; maxModelCallsPerRun: number },
  ): { monthlyCapCents: number; maxCalls: number } {
    const a = this.accounts.get(login.toLowerCase());
    return {
      monthlyCapCents: a?.monthlyCapCents ?? defaults.monthlyCapCents,
      maxCalls: a?.maxModelCallsPerRun ?? defaults.maxModelCallsPerRun,
    };
  }
  /** Set the account's monthly cap. Undefined leaves it unchanged; null clears it back to the default. */
  async setBudget(login: string, b: { monthlyCapCents?: number | null }): Promise<void> {
    await this.updateAccount(login, (a) => {
      if (b.monthlyCapCents === null) delete a.monthlyCapCents;
      else if (b.monthlyCapCents !== undefined) a.monthlyCapCents = b.monthlyCapCents;
    });
  }

  async setRepoCredential(repoFullName: string, kind: CredentialKind, plaintext: string): Promise<void> {
    await this.setRepoSettings(repoFullName, { credential: this.wrap(kind, plaintext) });
  }

  /**
   * Resolve the model credential for a run: repo override -> account -> null.
   * Returns the decrypted secret + kind + which source it came from.
   */
  resolveCredential(
    accountLogin: string | undefined,
    repoFullName: string,
  ): { secret: string; kind: CredentialKind; source: 'repo' | 'account' } | null {
    const repo = this.repoSettings.get(repoFullName.toLowerCase());
    if (repo?.credential) {
      const s = decryptSecret(repo.credential.ciphertext, this.encKey);
      if (s) return { secret: s, kind: repo.credential.kind, source: 'repo' };
    }
    if (accountLogin) {
      const acct = this.accountCred.get(accountLogin.toLowerCase());
      if (acct) {
        const s = decryptSecret(acct.ciphertext, this.encKey);
        if (s) return { secret: s, kind: acct.kind, source: 'account' };
      }
    }
    return null;
  }

  private wrap(kind: CredentialKind, plaintext: string): StoredCredential {
    return {
      kind,
      ciphertext: encryptSecret(plaintext, this.encKey),
      lastFour: '…' + plaintext.slice(-4),
      updatedAt: this.now(),
    };
  }
}
