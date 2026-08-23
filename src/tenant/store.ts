/**
 * Multi-tenant state for the internal SaaS: invitations, accounts, sessions,
 * per-account Claude credentials, and per-repo overrides. In-memory for v1
 * (the shape maps cleanly onto Postgres tables later). Credentials are stored
 * encrypted (AES-256-GCM); the plaintext exists only transiently in the
 * gateway/runner at run time.
 */
import type postgres from 'postgres';
import { encryptSecret, decryptSecret } from '../shared/crypto.ts';
import type { CredentialKind } from '../domain/types.ts';

type Sql = ReturnType<typeof postgres>;

export interface StoredCredential {
  kind: CredentialKind;
  ciphertext: string;
  lastFour: string; // for display, e.g. "…AAAA"
  updatedAt: Date;
}

/** A connected Fly.io account: the API token (encrypted) + which app/image
 * to launch sandbox machines in. Lets each tenant bring their own Fly. */
export interface FlyConfig {
  apiTokenCiphertext: string;
  app: string;
  image: string;
  lastFour: string;
}

export interface TriggerOverride {
  /** Issue label that starts a fix (default `fix-me`). */
  label?: string;
  /** Title/body opening slug (default `fix:`). */
  slug?: string;
  /** Issue-comment command (default `/fix`). */
  command?: string;
}

/** Per-account trigger defaults: each mechanism has an on/off switch + a word. */
export interface AccountTriggers {
  labelOn: boolean; label: string;
  slugOn: boolean; slug: string;
  commandOn: boolean; command: string;
}
export const DEFAULT_ACCOUNT_TRIGGERS: AccountTriggers = {
  labelOn: true, label: 'fix-me',
  slugOn: true, slug: 'fix:',
  commandOn: true, command: '/fix',
};

export interface RepoSettings {
  modelTier?: 'sonnet' | 'opus';
  budgetCents?: number;
  /** Optional repo-level credential override (wins over the account's). */
  credential?: StoredCredential;
  /** Optional repo-level Fly override (wins over the account's). */
  fly?: FlyConfig;
  /** Arbitrary env the deployer wants injected for this repo's runs. */
  env?: Record<string, string>;
  /** Per-repo trigger overrides (blank fields inherit the defaults). */
  trigger?: TriggerOverride;
  /** Explicit CLAUDE model id for this repo (e.g. claude-opus-5). */
  model?: string;
  /** Explicit CODEX model id for this repo ('' = let codex pick). Separate from
   * `model` because a model only means anything on its own lane: mixing them
   * hands a Claude id to `codex -m`, which rejects it. */
  codexModel?: string;
  /** Which model lane this repo uses (overrides the account default lane). */
  lane?: 'claude' | 'codex';
  /** Reasoning effort for the codex lane (low|medium|high); ignored for claude. */
  effort?: string;
  /** The account that owns/configured this repo (for dashboard listing). */
  accountLogin?: string;
  /** Master on/off for this repo. Undefined or true = enabled. */
  enabled?: boolean;
}

export interface Account {
  login: string;
  invitedBy: string;
  createdAt: Date;
  role?: 'admin' | 'user';
  email?: string;
  /** Account-wide default model id for the claude lane (applies to all repos). */
  defaultModel?: string;
  /** Which model lane the account uses by default (claude|codex). */
  defaultLane?: 'claude' | 'codex';
  /** Default model id for the codex lane (empty = codex's own default). */
  codexModel?: string;
  /** Default reasoning effort for the codex lane (low|medium|high). */
  codexEffort?: string;
  /** Review new PRs on the account's repos (default on). */
  prReviewOn?: boolean;
  /** Skip review + ask to split when additions exceed this (default 7000). */
  prReviewMaxAdds?: number;
  /** Triage failed CI runs on the account's repos (default on). */
  ciTriageOn?: boolean;
  /** Account budget caps; null/undefined means use the deployment env default. */
  monthlyCapCents?: number;
  perRunCapCents?: number;
  maxModelCallsPerRun?: number;
}

export interface EmailInvite {
  email: string;
  invitedBy: string;
  status: 'pending' | 'accepted' | 'revoked';
  githubLogin?: string;
  createdAt: Date;
  acceptedAt?: Date;
}

export class TenantStore {
  private readonly invites = new Set<string>();
  private readonly emailInvites = new Map<string, EmailInvite>(); // key: lowercased email
  private readonly accounts = new Map<string, Account>();
  private readonly accountCred = new Map<string, StoredCredential>();
  // Codex-lane credential, stored separately so the existing claude-lane table is untouched.
  private readonly accountCodexCred = new Map<string, { kind: string; ciphertext: string; lastFour: string; refreshedAt?: Date; rejectedAt?: Date }>();
  private readonly accountFly = new Map<string, FlyConfig>();
  private readonly accountTriggers = new Map<string, AccountTriggers>();
  private readonly repoSettings = new Map<string, RepoSettings>(); // key: owner/repo
  private readonly installations = new Map<number, string>(); // installationId -> accountLogin

  /**
   * `sql` (optional) makes the store durable: reads stay in-memory (hydrated by
   * load() at boot), writes are mirrored to Postgres write-through. Without it
   * the store is pure in-memory (tests, dev).
   */
  constructor(
    private readonly encKey: string,
    private readonly sql?: Sql,
  ) {}

  /** Fire-and-forget write-through; logs on failure, never blocks the caller. */
  private p(run: (sql: Sql) => Promise<unknown>): void {
    if (!this.sql) return;
    void run(this.sql).catch((e) => console.error('[tenant] persist failed:', (e as Error).message));
  }

  /** Hydrate all in-memory maps from Postgres at boot. */
  async load(): Promise<void> {
    if (!this.sql) return;
    const sql = this.sql;
    for (const r of await sql`select login from invites`) this.invites.add(String(r['login']).toLowerCase());
    for (const r of await sql`select email, invited_by, status, github_login, created_at, accepted_at from email_invites`)
      this.emailInvites.set(String(r['email']).toLowerCase(), {
        email: r['email'] as string,
        invitedBy: (r['invited_by'] as string) ?? 'admin',
        status: (r['status'] as EmailInvite['status']) ?? 'pending',
        ...(r['github_login'] ? { githubLogin: r['github_login'] as string } : {}),
        createdAt: new Date(r['created_at'] as string),
        ...(r['accepted_at'] ? { acceptedAt: new Date(r['accepted_at'] as string) } : {}),
      });
    for (const r of await sql`select login, invited_by, created_at, role, email, default_model, default_lane, codex_model, codex_effort, pr_review_on, pr_review_max_adds, ci_triage_on, monthly_cap_cents, per_run_cap_cents, max_model_calls_per_run from accounts`)
      this.accounts.set(String(r['login']).toLowerCase(), {
        login: r['login'] as string,
        invitedBy: r['invited_by'] as string,
        createdAt: new Date(r['created_at'] as string),
        ...(r['role'] ? { role: r['role'] as 'admin' | 'user' } : {}),
        ...(r['email'] ? { email: r['email'] as string } : {}),
        ...(r['default_model'] ? { defaultModel: r['default_model'] as string } : {}),
        ...(r['default_lane'] === 'codex' ? { defaultLane: 'codex' as const } : {}),
        ...(r['codex_model'] ? { codexModel: r['codex_model'] as string } : {}),
        ...(r['codex_effort'] ? { codexEffort: r['codex_effort'] as string } : {}),
        ...(r['pr_review_on'] != null ? { prReviewOn: r['pr_review_on'] as boolean } : {}),
        ...(r['pr_review_max_adds'] != null ? { prReviewMaxAdds: r['pr_review_max_adds'] as number } : {}),
        ...(r['ci_triage_on'] != null ? { ciTriageOn: r['ci_triage_on'] as boolean } : {}),
        ...(r['monthly_cap_cents'] != null ? { monthlyCapCents: r['monthly_cap_cents'] as number } : {}),
        ...(r['per_run_cap_cents'] != null ? { perRunCapCents: r['per_run_cap_cents'] as number } : {}),
        ...(r['max_model_calls_per_run'] != null ? { maxModelCallsPerRun: r['max_model_calls_per_run'] as number } : {}),
      });
    for (const r of await sql`select installation_id, account_login from installations_map`)
      this.installations.set(Number(r['installation_id']), String(r['account_login']).toLowerCase());
    for (const r of await sql`select * from account_credentials`)
      this.accountCred.set(String(r['account_login']).toLowerCase(), { kind: r['kind'] as CredentialKind, ciphertext: r['ciphertext'] as string, lastFour: r['last_four'] as string, updatedAt: new Date(r['updated_at'] as string) });
    for (const r of await sql`select * from account_codex_credentials`)
      this.accountCodexCred.set(String(r['account_login']).toLowerCase(), {
        kind: r['kind'] as string,
        ciphertext: r['ciphertext'] as string,
        lastFour: r['last_four'] as string,
        ...(r['refreshed_at'] ? { refreshedAt: new Date(r['refreshed_at'] as string) } : {}),
        ...(r['rejected_at'] ? { rejectedAt: new Date(r['rejected_at'] as string) } : {}),
      });
    for (const r of await sql`select * from account_fly`)
      this.accountFly.set(String(r['account_login']).toLowerCase(), { apiTokenCiphertext: r['api_token_ciphertext'] as string, app: r['app'] as string, image: r['image'] as string, lastFour: r['last_four'] as string });
    for (const r of await sql`select * from account_triggers`)
      this.accountTriggers.set(String(r['account_login']).toLowerCase(), {
        labelOn: r['label_on'] as boolean, label: r['label'] as string,
        slugOn: r['slug_on'] as boolean, slug: r['slug'] as string,
        commandOn: r['command_on'] as boolean, command: r['command'] as string,
      });
    for (const r of await sql`select * from repo_settings`) {
      const s: RepoSettings = {};
      if (r['model_tier']) s.modelTier = r['model_tier'] as 'sonnet' | 'opus';
      if (r['budget_cents'] != null) s.budgetCents = r['budget_cents'] as number;
      if (r['cred_ciphertext']) s.credential = { kind: r['cred_kind'] as CredentialKind, ciphertext: r['cred_ciphertext'] as string, lastFour: r['cred_last_four'] as string, updatedAt: new Date(0) };
      if (r['fly_api_token_ciphertext']) s.fly = { apiTokenCiphertext: r['fly_api_token_ciphertext'] as string, app: r['fly_app'] as string, image: r['fly_image'] as string, lastFour: r['fly_last_four'] as string };
      if (r['env']) s.env = r['env'] as Record<string, string>;
      if (r['trigger_label'] || r['trigger_slug'] || r['trigger_command']) {
        s.trigger = {
          ...(r['trigger_label'] ? { label: r['trigger_label'] as string } : {}),
          ...(r['trigger_slug'] ? { slug: r['trigger_slug'] as string } : {}),
          ...(r['trigger_command'] ? { command: r['trigger_command'] as string } : {}),
        };
      }
      if (r['account_login']) s.accountLogin = r['account_login'] as string;
      if (r['model']) s.model = r['model'] as string;
      if (r['codex_model']) s.codexModel = r['codex_model'] as string;
      if (r['lane'] === 'codex' || r['lane'] === 'claude') s.lane = r['lane'] as 'claude' | 'codex';
      if (r['effort']) s.effort = r['effort'] as string;
      if (r['enabled'] != null) s.enabled = r['enabled'] as boolean;
      this.repoSettings.set(String(r['repo_full_name']).toLowerCase(), s);
    }
  }

  // --- invitations ---
  invite(login: string, by = 'system'): void {
    this.invites.add(login.toLowerCase());
    this.p((sql) => sql`insert into invites (login, invited_by) values (${login.toLowerCase()}, ${by}) on conflict do nothing`);
  }
  isInvited(login: string): boolean {
    return this.invites.has(login.toLowerCase());
  }
  listInvites(): string[] {
    return [...this.invites];
  }

  // --- email invitations (admin sends a link before the login is known) ---
  createEmailInvite(email: string, invitedBy = 'admin'): EmailInvite {
    const key = email.toLowerCase();
    const existing = this.emailInvites.get(key);
    const inv: EmailInvite = existing
      ? { ...existing, status: 'pending', invitedBy }
      : { email, invitedBy, status: 'pending', createdAt: new Date(0) };
    this.emailInvites.set(key, inv);
    this.p((sql) => sql`
      insert into email_invites (email, invited_by, status) values (${key}, ${invitedBy}, 'pending')
      on conflict (email) do update set invited_by = excluded.invited_by, status = 'pending'`);
    return inv;
  }
  isEmailInvitePending(email: string): boolean {
    return this.emailInvites.get(email.toLowerCase())?.status === 'pending';
  }
  listEmailInvites(): EmailInvite[] {
    return [...this.emailInvites.values()].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }
  acceptEmailInvite(email: string, githubLogin: string): void {
    const key = email.toLowerCase();
    const inv = this.emailInvites.get(key);
    if (inv) {
      inv.status = 'accepted';
      inv.githubLogin = githubLogin;
      inv.acceptedAt = new Date(0);
      this.p((sql) => sql`update email_invites set status = 'accepted', github_login = ${githubLogin.toLowerCase()}, accepted_at = now() where email = ${key}`);
    }
    // Bind the login so future logins pass the gate without the invite link.
    this.invite(githubLogin, `email:${key}`);
    this.ensureAccount(githubLogin, `email:${key}`, { email });
  }
  revokeEmailInvite(email: string): void {
    const key = email.toLowerCase();
    const inv = this.emailInvites.get(key);
    if (inv) inv.status = 'revoked';
    this.p((sql) => sql`update email_invites set status = 'revoked' where email = ${key}`);
  }

  // --- accounts (created on first successful invited login) ---
  ensureAccount(login: string, invitedBy = 'invite', opts: { role?: 'admin' | 'user'; email?: string } = {}): Account {
    const key = login.toLowerCase();
    const existing = this.accounts.get(key);
    if (existing) {
      let changed = false;
      if (opts.role && existing.role !== opts.role) { existing.role = opts.role; changed = true; }
      if (opts.email && existing.email !== opts.email) { existing.email = opts.email; changed = true; }
      if (changed) this.p((sql) => sql`update accounts set role = ${existing.role ?? null}, email = ${existing.email ?? null} where login = ${key}`);
      return existing;
    }
    const acct: Account = { login, invitedBy, createdAt: new Date(0), ...(opts.role ? { role: opts.role } : {}), ...(opts.email ? { email: opts.email } : {}) };
    this.accounts.set(key, acct);
    this.p((sql) => sql`insert into accounts (login, invited_by, role, email) values (${key}, ${invitedBy}, ${opts.role ?? null}, ${opts.email ?? null}) on conflict (login) do update set role = coalesce(excluded.role, accounts.role), email = coalesce(excluded.email, accounts.email)`);
    return acct;
  }
  getAccount(login: string): Account | undefined {
    return this.accounts.get(login.toLowerCase());
  }
  setRole(login: string, role: 'admin' | 'user'): void {
    this.ensureAccount(login, 'role', { role });
  }
  isAdmin(login: string): boolean {
    return this.accounts.get(login.toLowerCase())?.role === 'admin';
  }

  // --- installation ownership ---
  linkInstallation(installationId: number, accountLogin: string): void {
    this.installations.set(installationId, accountLogin.toLowerCase());
    this.p((sql) => sql`insert into installations_map (installation_id, account_login) values (${installationId}, ${accountLogin.toLowerCase()}) on conflict (installation_id) do update set account_login = excluded.account_login`);
  }
  accountForInstallation(installationId: number): string | undefined {
    return this.installations.get(installationId);
  }

  // --- account credential ---
  setAccountCredential(login: string, kind: CredentialKind, plaintext: string): void {
    const c = this.wrap(kind, plaintext);
    this.accountCred.set(login.toLowerCase(), c);
    this.p((sql) => sql`insert into account_credentials (account_login, kind, ciphertext, last_four) values (${login.toLowerCase()}, ${c.kind}, ${c.ciphertext}, ${c.lastFour}) on conflict (account_login) do update set kind = excluded.kind, ciphertext = excluded.ciphertext, last_four = excluded.last_four, updated_at = now()`);
  }
  clearAccountCredential(login: string): void {
    this.accountCred.delete(login.toLowerCase());
    this.p((sql) => sql`delete from account_credentials where account_login = ${login.toLowerCase()}`);
  }
  accountCredentialInfo(login: string): { kind: CredentialKind; lastFour: string } | null {
    const c = this.accountCred.get(login.toLowerCase());
    return c ? { kind: c.kind, lastFour: c.lastFour } : null;
  }

  // --- codex-lane credential (peer of the claude-lane account credential) ---
  setCodexCredential(login: string, kind: string, plaintext: string): void {
    // Reconnecting clears any permanent-rejection latch: this is a brand new
    // chain, so past invalid_grant results say nothing about it.
    const c = { kind, ciphertext: encryptSecret(plaintext, this.encKey), lastFour: '…' + plaintext.slice(-4) };
    this.accountCodexCred.set(login.toLowerCase(), c);
    this.p((sql) => sql`insert into account_codex_credentials (account_login, kind, ciphertext, last_four, refreshed_at, rejected_at) values (${login.toLowerCase()}, ${c.kind}, ${c.ciphertext}, ${c.lastFour}, null, null) on conflict (account_login) do update set kind = excluded.kind, ciphertext = excluded.ciphertext, last_four = excluded.last_four, refreshed_at = null, rejected_at = null, updated_at = now()`);
  }
  clearCodexCredential(login: string): void {
    this.accountCodexCred.delete(login.toLowerCase());
    this.p((sql) => sql`delete from account_codex_credentials where account_login = ${login.toLowerCase()}`);
  }
  accountCodexCredentialInfo(login: string): { kind: string; lastFour: string } | null {
    const c = this.accountCodexCred.get(login.toLowerCase());
    return c ? { kind: c.kind, lastFour: c.lastFour } : null;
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
   * Persist a rotated codex chain, but ONLY if the stored secret is still the
   * one the caller started from (compare-and-swap). A refresh token rotates per
   * use, so a blind write could clobber a newer chain another dispatch just
   * obtained and strand the account. Returns false when the CAS failed, which
   * means someone else refreshed first and the caller should re-read.
   */
  updateCodexSecretIfUnchanged(login: string, expectedSecret: string, nextSecret: string): boolean {
    const key = login.toLowerCase();
    const c = this.accountCodexCred.get(key);
    if (!c) return false;
    if (decryptSecret(c.ciphertext, this.encKey) !== expectedSecret) return false;
    c.ciphertext = encryptSecret(nextSecret, this.encKey);
    c.lastFour = '…' + nextSecret.slice(-4);
    c.refreshedAt = new Date();
    delete c.rejectedAt; // a successful refresh clears any stale latch
    this.p((sql) => sql`update account_codex_credentials set ciphertext = ${c.ciphertext}, last_four = ${c.lastFour}, refreshed_at = now(), rejected_at = null, updated_at = now() where account_login = ${key}`);
    return true;
  }

  /**
   * Latch a permanent refresh rejection. The refresh token rotates per use, so
   * an invalid_grant can never succeed later: recording it stops us retrying on
   * every run and lets the UI say "reconnect" instead of failing silently.
   */
  markCodexRejected(login: string): void {
    const key = login.toLowerCase();
    const c = this.accountCodexCred.get(key);
    if (!c) return;
    c.rejectedAt = new Date();
    this.p((sql) => sql`update account_codex_credentials set rejected_at = now() where account_login = ${key}`);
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
  setDefaultLane(login: string, lane: 'claude' | 'codex'): void {
    const key = login.toLowerCase();
    const a = this.accounts.get(key); if (a) a.defaultLane = lane;
    this.p((sql) => sql`update accounts set default_lane = ${lane} where login = ${key}`);
  }
  setCodexDefaults(login: string, model: string | null, effort: string | null): void {
    const key = login.toLowerCase();
    const a = this.accounts.get(key);
    if (a) {
      if (model) a.codexModel = model; else delete a.codexModel;
      if (effort) a.codexEffort = effort; else delete a.codexEffort;
    }
    this.p((sql) => sql`update accounts set codex_model = ${model || null}, codex_effort = ${effort || null} where login = ${key}`);
  }
  /**
   * Model id for a lane: repo override -> account per-lane default -> platform
   * default ('' = let codex pick).
   *
   * The per-repo `model` override is a single field whose options are the live
   * Claude catalog, so it is a CLAUDE-lane override only. Applying it to codex
   * handed a Claude id to `codex -m`, which rejects it and the run dies
   * ("model unreachable"). Codex therefore resolves from the account's codex
   * default; a per-repo codex model is a separate field (follow-up).
   */
  resolveLaneModel(login: string | undefined, repoFullName: string, lane: 'claude' | 'codex', platformDefault = ''): string {
    const a = login ? this.accounts.get(login.toLowerCase()) : undefined;
    const repo = this.repoSettings.get(repoFullName.toLowerCase());
    // Each lane reads only ITS OWN saved model, at both levels. A model chosen
    // for one lane is never offered to the other, so switching lanes can never
    // hand a Claude id to codex (or the reverse).
    return lane === 'codex'
      ? (repo?.codexModel ?? a?.codexModel ?? '')
      : (repo?.model ?? a?.defaultModel ?? platformDefault);
  }
  /** Codex reasoning effort: repo override -> account default -> medium. */
  resolveCodexEffort(login: string | undefined, repoFullName: string): string {
    const repo = this.repoSettings.get(repoFullName.toLowerCase())?.effort;
    return repo ?? (login ? this.accounts.get(login.toLowerCase())?.codexEffort : undefined) ?? 'medium';
  }

  // --- account Fly.io connection ---
  setAccountFly(login: string, apiToken: string, app: string, image: string): void {
    const f: FlyConfig = { apiTokenCiphertext: encryptSecret(apiToken, this.encKey), app, image, lastFour: '…' + apiToken.slice(-4) };
    this.accountFly.set(login.toLowerCase(), f);
    this.p((sql) => sql`insert into account_fly (account_login, api_token_ciphertext, app, image, last_four) values (${login.toLowerCase()}, ${f.apiTokenCiphertext}, ${f.app}, ${f.image}, ${f.lastFour}) on conflict (account_login) do update set api_token_ciphertext = excluded.api_token_ciphertext, app = excluded.app, image = excluded.image, last_four = excluded.last_four, updated_at = now()`);
  }
  clearAccountFly(login: string): void {
    this.accountFly.delete(login.toLowerCase());
    this.p((sql) => sql`delete from account_fly where account_login = ${login.toLowerCase()}`);
  }
  accountFlyInfo(login: string): { app: string; image: string; lastFour: string } | null {
    const f = this.accountFly.get(login.toLowerCase());
    return f ? { app: f.app, image: f.image, lastFour: f.lastFour } : null;
  }

  /** Resolve the Fly config for a run: repo override -> account -> null. */
  resolveFly(
    accountLogin: string | undefined,
    repoFullName: string,
  ): { apiToken: string; app: string; image: string } | null {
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
  setRepoSettings(repoFullName: string, patch: Partial<RepoSettings>): void {
    const cur = this.repoSettings.get(repoFullName.toLowerCase()) ?? {};
    const next = { ...cur, ...patch };
    this.repoSettings.set(repoFullName.toLowerCase(), next);
    this.p((sql) => sql`
      insert into repo_settings (repo_full_name, model_tier, budget_cents, cred_kind, cred_ciphertext, cred_last_four, fly_api_token_ciphertext, fly_app, fly_image, fly_last_four, env, trigger_label, trigger_slug, trigger_command, account_login, model, codex_model, lane, effort, enabled)
      values (${repoFullName.toLowerCase()}, ${next.modelTier ?? null}, ${next.budgetCents ?? null},
        ${next.credential?.kind ?? null}, ${next.credential?.ciphertext ?? null}, ${next.credential?.lastFour ?? null},
        ${next.fly?.apiTokenCiphertext ?? null}, ${next.fly?.app ?? null}, ${next.fly?.image ?? null}, ${next.fly?.lastFour ?? null},
        ${next.env ? sql.json(next.env as never) : null},
        ${next.trigger?.label ?? null}, ${next.trigger?.slug ?? null}, ${next.trigger?.command ?? null}, ${next.accountLogin ?? null}, ${next.model ?? null}, ${next.codexModel ?? null}, ${next.lane ?? null}, ${next.effort ?? null}, ${next.enabled ?? true})
      on conflict (repo_full_name) do update set
        model_tier = excluded.model_tier, budget_cents = excluded.budget_cents,
        cred_kind = excluded.cred_kind, cred_ciphertext = excluded.cred_ciphertext, cred_last_four = excluded.cred_last_four,
        fly_api_token_ciphertext = excluded.fly_api_token_ciphertext, fly_app = excluded.fly_app, fly_image = excluded.fly_image, fly_last_four = excluded.fly_last_four,
        env = excluded.env,
        trigger_label = excluded.trigger_label, trigger_slug = excluded.trigger_slug, trigger_command = excluded.trigger_command,
        account_login = coalesce(excluded.account_login, repo_settings.account_login),
        model = excluded.model, codex_model = excluded.codex_model, lane = excluded.lane, effort = excluded.effort, enabled = excluded.enabled`);
  }

  // --- account-level trigger defaults (with on/off switches) ---
  getAccountTriggers(login: string): AccountTriggers {
    return this.accountTriggers.get(login.toLowerCase()) ?? { ...DEFAULT_ACCOUNT_TRIGGERS };
  }
  setAccountTriggers(login: string, t: AccountTriggers): void {
    const key = login.toLowerCase();
    this.accountTriggers.set(key, t);
    this.p((sql) => sql`
      insert into account_triggers (account_login, label_on, label, slug_on, slug, command_on, command)
      values (${key}, ${t.labelOn}, ${t.label}, ${t.slugOn}, ${t.slug}, ${t.commandOn}, ${t.command})
      on conflict (account_login) do update set
        label_on = excluded.label_on, label = excluded.label,
        slug_on = excluded.slug_on, slug = excluded.slug,
        command_on = excluded.command_on, command = excluded.command, updated_at = now()`);
  }

  /**
   * Resolved trigger words for a repo. Resolution per mechanism:
   * repo override -> account default (respecting its on/off switch) -> global.
   * A disabled mechanism yields an empty value so the router never matches it.
   */
  resolveTriggers(
    accountLogin: string | undefined,
    repoFullName: string,
    defaults: { label: string; slugs: readonly string[]; command: string },
  ): { label: string; slugs: string[]; command: string } {
    const at = accountLogin ? this.accountTriggers.get(accountLogin.toLowerCase()) : undefined;
    const acctLabel = at ? (at.labelOn ? at.label : '') : defaults.label;
    const acctSlug = at ? (at.slugOn ? at.slug : '') : (defaults.slugs[0] ?? '');
    const acctCommand = at ? (at.commandOn ? at.command : '') : defaults.command;
    const repo = this.repoSettings.get(repoFullName.toLowerCase())?.trigger;
    const label = repo?.label ?? acctLabel;
    const slug = repo?.slug ?? acctSlug;
    const command = repo?.command ?? acctCommand;
    return { label, slugs: slug ? [slug] : [], command };
  }

  // --- model selection ---
  getAccountModel(login: string): string | undefined {
    return this.accounts.get(login.toLowerCase())?.defaultModel;
  }
  setAccountModel(login: string, model: string | null): void {
    const key = login.toLowerCase();
    const acct = this.ensureAccount(login);
    if (model) acct.defaultModel = model; else delete acct.defaultModel;
    this.p((sql) => sql`update accounts set default_model = ${model || null} where login = ${key}`);
  }
  // --- PR review settings ---
  getPrReview(login: string): { on: boolean; maxAdds: number } {
    const a = this.accounts.get(login.toLowerCase());
    return { on: a?.prReviewOn ?? true, maxAdds: a?.prReviewMaxAdds ?? 7000 };
  }
  setPrReview(login: string, on: boolean, maxAdds: number): void {
    const key = login.toLowerCase();
    const acct = this.ensureAccount(login);
    acct.prReviewOn = on;
    acct.prReviewMaxAdds = maxAdds;
    this.p((sql) => sql`update accounts set pr_review_on = ${on}, pr_review_max_adds = ${maxAdds} where login = ${key}`);
  }
  getCiTriage(login: string): { on: boolean } {
    return { on: this.accounts.get(login.toLowerCase())?.ciTriageOn ?? true };
  }
  setCiTriage(login: string, on: boolean): void {
    const key = login.toLowerCase();
    this.ensureAccount(login).ciTriageOn = on;
    this.p((sql) => sql`update accounts set ci_triage_on = ${on} where login = ${key}`);
  }
  /** Resolve budget caps: the account value if set, else the deployment default.
   * monthlyCapCents and perRunCapCents are configurable per account. maxCalls is
   * currently a deployment-level ceiling (the gateway enforces a single global
   * per-run call cap), so a per-account value is not yet enforced; the column is
   * reserved for a future gateway-token change. */
  getBudget(login: string, defaults: { monthlyCapCents: number; perRunCapCents: number; maxModelCallsPerRun: number }): { monthlyCapCents: number; perRunCapCents: number; maxCalls: number } {
    const a = this.accounts.get(login.toLowerCase());
    return {
      monthlyCapCents: a?.monthlyCapCents ?? defaults.monthlyCapCents,
      perRunCapCents: a?.perRunCapCents ?? defaults.perRunCapCents,
      maxCalls: a?.maxModelCallsPerRun ?? defaults.maxModelCallsPerRun,
    };
  }
  /** Set account budget caps. Undefined fields are left unchanged; null clears back to the default. */
  setBudget(login: string, b: { monthlyCapCents?: number | null; perRunCapCents?: number | null }): void {
    const key = login.toLowerCase();
    const acct = this.ensureAccount(login);
    if (b.monthlyCapCents !== undefined) { if (b.monthlyCapCents === null) delete acct.monthlyCapCents; else acct.monthlyCapCents = b.monthlyCapCents; }
    if (b.perRunCapCents !== undefined) { if (b.perRunCapCents === null) delete acct.perRunCapCents; else acct.perRunCapCents = b.perRunCapCents; }
    this.p((sql) => sql`update accounts set monthly_cap_cents = ${acct.monthlyCapCents ?? null}, per_run_cap_cents = ${acct.perRunCapCents ?? null} where login = ${key}`);
  }

  setRepoCredential(repoFullName: string, kind: CredentialKind, plaintext: string): void {
    this.setRepoSettings(repoFullName, { credential: this.wrap(kind, plaintext) });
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
      updatedAt: new Date(0),
    };
  }
}
