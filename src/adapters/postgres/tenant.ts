/**
 * The Postgres tenant repository: installation accounts, their credentials,
 * runners, triggers and repository settings. Every write is one statement
 * the caller awaits, and the codex credential swap is a row-locked
 * transaction, so two instances refreshing the same rotating chain cannot
 * both store a result.
 */
import type postgres from 'postgres';
import type {
  Account,
  AccountTriggers,
  CodexCredential,
  CredentialKind,
  FlyConfig,
  RepoSettings,
  StoredCredential,
  TenantRepository,
  TenantRows,
} from '../../ports/index.ts';
import { DEFAULT_ACCOUNT_TRIGGERS } from '../../tenant/store.ts';

type Sql = postgres.Sql;
type Row = Record<string, unknown>;

/**
 * Read a stored slug list. Persisted as JSON; anything unparseable or not a
 * list of non-empty strings reads as "not set" so the caller falls back to a
 * default rather than configuring a repository with garbage.
 */
function parseSlugs(raw: string | null | undefined): string[] | null {
  if (!raw) return null;
  try {
    const v: unknown = JSON.parse(raw);
    if (!Array.isArray(v)) return null;
    const out = v.filter((s): s is string => typeof s === 'string' && s.trim().length > 0);
    return out.length ? out : null;
  } catch {
    return null;
  }
}

const date = (v: unknown): Date => new Date(v as string);

function accountFrom(r: Row): Account {
  return {
    login: String(r['login']).toLowerCase(),
    createdAt: date(r['created_at']),
    ...(r['email'] ? { email: r['email'] as string } : {}),
    ...(r['default_model'] ? { defaultModel: r['default_model'] as string } : {}),
    ...(r['default_lane'] === 'codex' || r['default_lane'] === 'claude' ? { defaultLane: r['default_lane'] as 'claude' | 'codex' } : {}),
    ...(r['codex_model'] ? { codexModel: r['codex_model'] as string } : {}),
    ...(r['codex_effort'] ? { codexEffort: r['codex_effort'] as string } : {}),
    ...(r['pr_review_on'] != null ? { prReviewOn: r['pr_review_on'] as boolean } : {}),
    ...(r['pr_review_max_adds'] != null ? { prReviewMaxAdds: r['pr_review_max_adds'] as number } : {}),
    ...(r['ci_triage_on'] != null ? { ciTriageOn: r['ci_triage_on'] as boolean } : {}),
    ...(r['monthly_cap_cents'] != null ? { monthlyCapCents: r['monthly_cap_cents'] as number } : {}),
    ...(r['max_model_calls_per_run'] != null ? { maxModelCallsPerRun: r['max_model_calls_per_run'] as number } : {}),
  };
}

function codexFrom(r: Row): CodexCredential {
  return {
    kind: r['kind'] as string,
    ciphertext: r['ciphertext'] as string,
    lastFour: (r['last_four'] as string | null) ?? '',
    updatedAt: date(r['updated_at']),
    ...(r['refreshed_at'] ? { refreshedAt: date(r['refreshed_at']) } : {}),
    ...(r['rejected_at'] ? { rejectedAt: date(r['rejected_at']) } : {}),
  };
}

function repoFrom(r: Row): RepoSettings {
  const s: RepoSettings = {};
  if (r['model_tier']) s.modelTier = r['model_tier'] as 'sonnet' | 'opus';
  if (r['cred_ciphertext'])
    s.credential = {
      kind: r['cred_kind'] as CredentialKind,
      ciphertext: r['cred_ciphertext'] as string,
      lastFour: r['cred_last_four'] as string,
      updatedAt: new Date(0),
    };
  if (r['fly_api_token_ciphertext'])
    s.fly = {
      apiTokenCiphertext: r['fly_api_token_ciphertext'] as string,
      app: r['fly_app'] as string,
      image: r['fly_image'] as string,
      lastFour: r['fly_last_four'] as string,
    };
  if (r['env']) s.env = r['env'] as Record<string, string>;
  const slugs = parseSlugs(r['trigger_slugs'] as string | null);
  if (slugs) s.trigger = { slugs };
  if (r['auto_build'] != null) s.autoBuild = r['auto_build'] as boolean;
  if (r['account_login']) s.accountLogin = r['account_login'] as string;
  if (r['model']) s.model = r['model'] as string;
  if (r['codex_model']) s.codexModel = r['codex_model'] as string;
  if (r['lane'] === 'codex' || r['lane'] === 'claude') s.lane = r['lane'] as 'claude' | 'codex';
  if (r['effort']) s.effort = r['effort'] as string;
  if (r['enabled'] != null) s.enabled = r['enabled'] as boolean;
  return s;
}

export class PgTenantRepository implements TenantRepository {
  private readonly sql: Sql;

  constructor(sql: Sql) {
    this.sql = sql;
  }

  async load(): Promise<TenantRows> {
    const sql = this.sql;
    const [accounts, installations, credentials, codex, fly, triggers, repos] = await Promise.all([
      sql`select * from accounts`,
      sql`select installation_id, account_login from installations_map`,
      sql`select * from account_credentials`,
      sql`select * from account_codex_credentials`,
      sql`select * from account_fly`,
      sql`select * from account_triggers`,
      sql`select * from repo_settings`,
    ]);
    const login = (r: Row) => String(r['account_login']).toLowerCase();
    return {
      accounts: accounts.map(accountFrom),
      installations: installations.map((r) => ({ installationId: Number(r['installation_id']), accountLogin: login(r) })),
      credentials: credentials.map((r) => ({
        login: login(r),
        credential: {
          kind: r['kind'] as CredentialKind,
          ciphertext: r['ciphertext'] as string,
          lastFour: r['last_four'] as string,
          updatedAt: date(r['updated_at']),
        },
      })),
      codexCredentials: codex.map((r) => ({ login: login(r), credential: codexFrom(r) })),
      fly: fly.map((r) => ({
        login: login(r),
        fly: {
          apiTokenCiphertext: r['api_token_ciphertext'] as string,
          app: r['app'] as string,
          image: r['image'] as string,
          lastFour: r['last_four'] as string,
        },
      })),
      triggers: triggers.map((r) => ({
        login: login(r),
        triggers: {
          slugOn: (r['slug_on'] as boolean | null) ?? true,
          slugs: parseSlugs(r['slugs'] as string | null) ?? [...DEFAULT_ACCOUNT_TRIGGERS.slugs],
          autoBuild: (r['auto_build'] as boolean | null) ?? true,
          labelingOn: (r['labeling_on'] as boolean | null) ?? true,
        },
      })),
      repos: repos.map((r) => ({ repo: String(r['repo_full_name']).toLowerCase(), settings: repoFrom(r) })),
    };
  }

  async saveAccount(a: Account): Promise<void> {
    await this.sql`
      insert into accounts (login, created_at, email, default_model, default_lane, codex_model, codex_effort,
        pr_review_on, pr_review_max_adds, ci_triage_on, monthly_cap_cents, max_model_calls_per_run)
      values (${a.login}, ${a.createdAt}, ${a.email ?? null}, ${a.defaultModel ?? null}, ${a.defaultLane ?? null},
        ${a.codexModel ?? null}, ${a.codexEffort ?? null}, ${a.prReviewOn ?? true}, ${a.prReviewMaxAdds ?? 7000},
        ${a.ciTriageOn ?? true}, ${a.monthlyCapCents ?? null}, ${a.maxModelCallsPerRun ?? null})
      on conflict (login) do update set
        email = excluded.email, default_model = excluded.default_model, default_lane = excluded.default_lane,
        codex_model = excluded.codex_model, codex_effort = excluded.codex_effort,
        pr_review_on = excluded.pr_review_on, pr_review_max_adds = excluded.pr_review_max_adds,
        ci_triage_on = excluded.ci_triage_on, monthly_cap_cents = excluded.monthly_cap_cents,
        max_model_calls_per_run = excluded.max_model_calls_per_run`;
  }

  async linkInstallation(installationId: number, accountLogin: string): Promise<void> {
    await this.sql`insert into installations_map (installation_id, account_login) values (${installationId}, ${accountLogin})
      on conflict (installation_id) do update set account_login = excluded.account_login`;
  }

  async saveCredential(login: string, c: StoredCredential | null): Promise<void> {
    if (!c) {
      await this.sql`delete from account_credentials where account_login = ${login}`;
      return;
    }
    await this.sql`insert into account_credentials (account_login, kind, ciphertext, last_four)
      values (${login}, ${c.kind}, ${c.ciphertext}, ${c.lastFour})
      on conflict (account_login) do update set kind = excluded.kind, ciphertext = excluded.ciphertext,
        last_four = excluded.last_four, updated_at = now()`;
  }

  async saveCodexCredential(login: string, c: CodexCredential | null): Promise<void> {
    if (!c) {
      await this.sql`delete from account_codex_credentials where account_login = ${login}`;
      return;
    }
    await this.sql`insert into account_codex_credentials (account_login, kind, ciphertext, last_four, refreshed_at, rejected_at)
      values (${login}, ${c.kind}, ${c.ciphertext}, ${c.lastFour}, ${c.refreshedAt ?? null}, ${c.rejectedAt ?? null})
      on conflict (account_login) do update set kind = excluded.kind, ciphertext = excluded.ciphertext,
        last_four = excluded.last_four, refreshed_at = excluded.refreshed_at, rejected_at = excluded.rejected_at,
        updated_at = now()`;
  }

  async swapCodexCredential(
    login: string,
    isCurrent: (stored: CodexCredential) => boolean,
    next: (stored: CodexCredential) => CodexCredential,
  ): Promise<{ swapped: boolean; stored: CodexCredential | null }> {
    // The row lock holds every other swap of this account's chain until this
    // transaction ends, so the check and the write are one step.
    return (await this.sql.begin(async (tx) => {
      const [row] = await tx`select * from account_codex_credentials where account_login = ${login} for update`;
      if (!row) return { swapped: false, stored: null };
      const stored = codexFrom(row);
      if (!isCurrent(stored)) return { swapped: false, stored };
      const n = next(stored);
      await tx`update account_codex_credentials set kind = ${n.kind}, ciphertext = ${n.ciphertext}, last_four = ${n.lastFour},
        refreshed_at = ${n.refreshedAt ?? null}, rejected_at = ${n.rejectedAt ?? null}, updated_at = now()
        where account_login = ${login}`;
      return { swapped: true, stored: n };
    })) as { swapped: boolean; stored: CodexCredential | null };
  }

  async markCodexRejected(login: string, at: Date): Promise<void> {
    await this.sql`update account_codex_credentials set rejected_at = ${at} where account_login = ${login}`;
  }

  async saveFly(login: string, f: FlyConfig | null): Promise<void> {
    if (!f) {
      await this.sql`delete from account_fly where account_login = ${login}`;
      return;
    }
    await this.sql`insert into account_fly (account_login, api_token_ciphertext, app, image, last_four)
      values (${login}, ${f.apiTokenCiphertext}, ${f.app}, ${f.image}, ${f.lastFour})
      on conflict (account_login) do update set api_token_ciphertext = excluded.api_token_ciphertext, app = excluded.app,
        image = excluded.image, last_four = excluded.last_four, updated_at = now()`;
  }

  async saveTriggers(login: string, t: AccountTriggers): Promise<void> {
    await this.sql`insert into account_triggers (account_login, slug_on, slugs, auto_build, labeling_on)
      values (${login}, ${t.slugOn}, ${JSON.stringify(t.slugs)}, ${t.autoBuild}, ${t.labelingOn})
      on conflict (account_login) do update set slug_on = excluded.slug_on, slugs = excluded.slugs,
        auto_build = excluded.auto_build, labeling_on = excluded.labeling_on, updated_at = now()`;
  }

  async saveRepoSettings(repo: string, s: RepoSettings): Promise<void> {
    const sql = this.sql;
    await sql`
      insert into repo_settings (repo_full_name, model_tier, cred_kind, cred_ciphertext, cred_last_four, fly_api_token_ciphertext,
        fly_app, fly_image, fly_last_four, env, trigger_slugs, auto_build, account_login, model, codex_model, lane, effort, enabled)
      values (${repo}, ${s.modelTier ?? null},
        ${s.credential?.kind ?? null}, ${s.credential?.ciphertext ?? null}, ${s.credential?.lastFour ?? null},
        ${s.fly?.apiTokenCiphertext ?? null}, ${s.fly?.app ?? null}, ${s.fly?.image ?? null}, ${s.fly?.lastFour ?? null},
        ${s.env ? sql.json(s.env as never) : null},
        ${s.trigger?.slugs ? JSON.stringify(s.trigger.slugs) : null}, ${s.autoBuild ?? null}, ${s.accountLogin ?? null},
        ${s.model ?? null}, ${s.codexModel ?? null}, ${s.lane ?? null}, ${s.effort ?? null}, ${s.enabled ?? true})
      on conflict (repo_full_name) do update set
        model_tier = excluded.model_tier,
        cred_kind = excluded.cred_kind, cred_ciphertext = excluded.cred_ciphertext, cred_last_four = excluded.cred_last_four,
        fly_api_token_ciphertext = excluded.fly_api_token_ciphertext, fly_app = excluded.fly_app, fly_image = excluded.fly_image,
        fly_last_four = excluded.fly_last_four, env = excluded.env,
        trigger_slugs = excluded.trigger_slugs, auto_build = excluded.auto_build,
        account_login = coalesce(excluded.account_login, repo_settings.account_login),
        model = excluded.model, codex_model = excluded.codex_model, lane = excluded.lane, effort = excluded.effort,
        enabled = excluded.enabled`;
  }
}
