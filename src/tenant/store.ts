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

export interface RepoSettings {
  modelTier?: 'sonnet' | 'opus';
  budgetCents?: number;
  /** Optional repo-level credential override (wins over the account's). */
  credential?: StoredCredential;
  /** Optional repo-level Fly override (wins over the account's). */
  fly?: FlyConfig;
  /** Arbitrary env the deployer wants injected for this repo's runs. */
  env?: Record<string, string>;
}

export interface Account {
  login: string;
  invitedBy: string;
  createdAt: Date;
}

export class TenantStore {
  private readonly invites = new Set<string>();
  private readonly accounts = new Map<string, Account>();
  private readonly accountCred = new Map<string, StoredCredential>();
  private readonly accountFly = new Map<string, FlyConfig>();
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
    for (const r of await sql`select login, invited_by, created_at from accounts`)
      this.accounts.set(String(r['login']).toLowerCase(), { login: r['login'] as string, invitedBy: r['invited_by'] as string, createdAt: new Date(r['created_at'] as string) });
    for (const r of await sql`select installation_id, account_login from installations_map`)
      this.installations.set(Number(r['installation_id']), String(r['account_login']).toLowerCase());
    for (const r of await sql`select * from account_credentials`)
      this.accountCred.set(String(r['account_login']).toLowerCase(), { kind: r['kind'] as CredentialKind, ciphertext: r['ciphertext'] as string, lastFour: r['last_four'] as string, updatedAt: new Date(r['updated_at'] as string) });
    for (const r of await sql`select * from account_fly`)
      this.accountFly.set(String(r['account_login']).toLowerCase(), { apiTokenCiphertext: r['api_token_ciphertext'] as string, app: r['app'] as string, image: r['image'] as string, lastFour: r['last_four'] as string });
    for (const r of await sql`select * from repo_settings`) {
      const s: RepoSettings = {};
      if (r['model_tier']) s.modelTier = r['model_tier'] as 'sonnet' | 'opus';
      if (r['budget_cents'] != null) s.budgetCents = r['budget_cents'] as number;
      if (r['cred_ciphertext']) s.credential = { kind: r['cred_kind'] as CredentialKind, ciphertext: r['cred_ciphertext'] as string, lastFour: r['cred_last_four'] as string, updatedAt: new Date(0) };
      if (r['fly_api_token_ciphertext']) s.fly = { apiTokenCiphertext: r['fly_api_token_ciphertext'] as string, app: r['fly_app'] as string, image: r['fly_image'] as string, lastFour: r['fly_last_four'] as string };
      if (r['env']) s.env = r['env'] as Record<string, string>;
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

  // --- accounts (created on first successful invited login) ---
  ensureAccount(login: string, invitedBy = 'invite'): Account {
    const existing = this.accounts.get(login.toLowerCase());
    if (existing) return existing;
    const acct: Account = { login, invitedBy, createdAt: new Date(0) };
    this.accounts.set(login.toLowerCase(), acct);
    this.p((sql) => sql`insert into accounts (login, invited_by) values (${login.toLowerCase()}, ${invitedBy}) on conflict do nothing`);
    return acct;
  }
  getAccount(login: string): Account | undefined {
    return this.accounts.get(login.toLowerCase());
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
  setRepoSettings(repoFullName: string, patch: Partial<RepoSettings>): void {
    const cur = this.repoSettings.get(repoFullName.toLowerCase()) ?? {};
    const next = { ...cur, ...patch };
    this.repoSettings.set(repoFullName.toLowerCase(), next);
    this.p((sql) => sql`
      insert into repo_settings (repo_full_name, model_tier, budget_cents, cred_kind, cred_ciphertext, cred_last_four, fly_api_token_ciphertext, fly_app, fly_image, fly_last_four, env)
      values (${repoFullName.toLowerCase()}, ${next.modelTier ?? null}, ${next.budgetCents ?? null},
        ${next.credential?.kind ?? null}, ${next.credential?.ciphertext ?? null}, ${next.credential?.lastFour ?? null},
        ${next.fly?.apiTokenCiphertext ?? null}, ${next.fly?.app ?? null}, ${next.fly?.image ?? null}, ${next.fly?.lastFour ?? null},
        ${next.env ? sql.json(next.env as never) : null})
      on conflict (repo_full_name) do update set
        model_tier = excluded.model_tier, budget_cents = excluded.budget_cents,
        cred_kind = excluded.cred_kind, cred_ciphertext = excluded.cred_ciphertext, cred_last_four = excluded.cred_last_four,
        fly_api_token_ciphertext = excluded.fly_api_token_ciphertext, fly_app = excluded.fly_app, fly_image = excluded.fly_image, fly_last_four = excluded.fly_last_four,
        env = excluded.env`);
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
