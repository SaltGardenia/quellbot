/**
 * Postgres reads for the operator's admin console.
 *
 * EVERY query in this file is cross-tenant. That is the point of the file, and
 * it is why the file exists at all rather than an `all` flag on the scoped
 * queries in ./stores.ts: tenant isolation there is a WHERE clause built from a
 * FeedScope, and a bypass living inside that builder is one careless edit away
 * from leaking. Here the absence of a scope is the obvious, stated contract.
 *
 * The only caller is src/server/admin-data.ts, reached only from routes guarded
 * by isAdminLogin. Nothing here writes.
 *
 * Conventions match ./stores.ts: tagged templates, explicit casts so the driver
 * returns numbers rather than strings, `to_char(... at time zone 'UTC')` for day
 * buckets (a ::date cast maps to LOCAL midnight and shifts every bucket a day
 * west of UTC), and keyset row comparison for paging.
 *
 * One deliberate difference: money is summed as ::bigint, not the ::int the
 * scoped queries use. These sums span every tenant, so they reach int32's
 * ceiling (about $21m of cents) far sooner than any one account's, and an
 * overflow there fails the whole page rather than one tile.
 */
import type postgres from 'postgres';
import type { AdminStore } from '../../ports/index.ts';
import type { AccountLedger, AdminPulse, AdminRunRow, AdminRunsPage, AdminRunFilter, AdminRunsQuery } from '../../domain/admin.ts';
import { ADMIN_RUN_FILTERS, PULSE_LIST_ROWS, ZERO_LEDGER, bucketErrorCode, fillDays } from '../../domain/admin.ts';
import { BLOCKED_STATUSES, LIVE_STATUSES } from '../../domain/feed.ts';

type Sql = ReturnType<typeof postgres>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Start of a trailing window of `days` ending now, as an ISO string. */
function windowStart(now: Date, days: number): string {
  return new Date(now.getTime() - days * 86_400_000).toISOString();
}

export class PgAdminStore implements AdminStore {
  constructor(private readonly sql: Sql) {}

  async pulse(days: number): Promise<AdminPulse> {
    const now = new Date();
    const win = windowStart(now, days);
    // The window before this one, same length, so the delta compares like with
    // like rather than a trailing window against a calendar period.
    const prev = windowStart(now, days * 2);
    const blocked = this.sql(BLOCKED_STATUSES as string[]);

    const [accounts, signupDays, recentSignups, runTotals, runDays, act, activeAccts, failures, errors] = await Promise.all([
      this.sql`
        select
          count(*)::int as total,
          count(*) filter (where deleted_at is not null)::int as deleted,
          count(*) filter (where created_at >= ${win})::int as window,
          count(*) filter (where created_at >= ${prev} and created_at < ${win})::int as prev_window
        from accounts`,
      this.sql`
        select to_char(created_at at time zone 'UTC', 'YYYY-MM-DD') as day, count(*)::int as n
        from accounts where created_at >= ${win} group by 1`,
      this.sql`
        select login, created_at, invited_by
        from accounts order by created_at desc limit ${PULSE_LIST_ROWS}`,
      // A run "failed" here means it ended in a state the operator would want to
      // look at: the blocked set (policy, budget, timeout, provider error,
      // refused, error), never no_fix, which is an honest outcome rather than a
      // fault.
      this.sql`
        select
          count(*) filter (where created_at >= ${win})::int as window,
          count(*) filter (where created_at >= ${prev} and created_at < ${win})::int as prev_window,
          count(*) filter (where created_at >= ${win} and status in ${blocked})::int as failed_window,
          count(*) filter (where created_at >= ${prev} and created_at < ${win} and status in ${blocked})::int as failed_prev_window,
          count(*) filter (where created_at >= ${win} and pr_number is not null)::int as prs_window,
          coalesce(sum(cost_cents) filter (where created_at >= ${win}), 0)::bigint as cost_window
        from runs where created_at >= ${prev}`,
      this.sql`
        select to_char(created_at at time zone 'UTC', 'YYYY-MM-DD') as day,
               count(*)::int as n,
               count(*) filter (where status in ${blocked})::int as failed
        from runs where created_at >= ${win} group by 1`,
      this.sql`
        select
          count(*) filter (where created_at >= ${win})::int as window,
          count(*) filter (where created_at >= ${prev} and created_at < ${win})::int as prev_window,
          coalesce(sum(cost_cents) filter (where created_at >= ${win}), 0)::bigint as cost_window
        from activity where created_at >= ${prev}`,
      // "Active" is one account that did anything at all in the window. Fix runs
      // are keyed by installation and activity by login, so the two halves are
      // unioned on the account the installation maps to.
      //
      // Both sides are lowercased before the union. linkInstallation normalises
      // on the way in, but a row written before it did may not be, and the same
      // defence is already applied where installations are compared
      // (TenantStore.installationsForAccount). Without it 'Alice' and 'alice'
      // survive the union as two people.
      this.sql`
        select count(*)::int as n from (
          select lower(m.account_login) as login from installations_map m
            join runs r on r.installation_id = m.installation_id and r.created_at >= ${win}
          union
          select lower(account) from activity where created_at >= ${win}
        ) s`,
      this.sql`
        select r.id, r.installation_id, r.issue_number, r.status, r.sub_phase, r.model,
               r.cost_cents, r.pr_number, r.pr_state, r.error_code, r.abort_reason,
               r.created_at, r.finished_at,
               coalesce(n.full_name, 'repo:' || r.repo_id) as repo
        from runs r left join repo_names n on n.repo_id = r.repo_id
        where r.status in ${blocked}
        order by r.created_at desc limit ${PULSE_LIST_ROWS}`,
      // Only runs that actually ended badly, and the status stands in when no
      // code was recorded (a policy block records none), so this totals to
      // failed_window rather than to some smaller number beside it.
      this.sql`
        select coalesce(error_code, abort_reason, status) as code, count(*)::int as n
        from runs
        where created_at >= ${win} and status in ${blocked}
        group by 1`,
    ]);

    const a = accounts[0] ?? {};
    const rt = runTotals[0] ?? {};
    const ac = act[0] ?? {};

    // The raw codes fold into stable buckets in the process, not in SQL: the
    // catch-all in the orchestrator writes an exception message into error_code,
    // so grouping on the raw column alone yields a tail of unique strings.
    const buckets = new Map<string, number>();
    for (const row of errors as Array<Record<string, unknown>>) {
      const code = bucketErrorCode(row['code'] as string | null);
      if (code) buckets.set(code, (buckets.get(code) ?? 0) + Number(row['n'] ?? 0));
    }

    return {
      signups: {
        total: Number(a['total'] ?? 0),
        deleted: Number(a['deleted'] ?? 0),
        window: Number(a['window'] ?? 0),
        prevWindow: Number(a['prev_window'] ?? 0),
        daily: fillDays(
          (signupDays as Array<Record<string, unknown>>).map((d) => ({ day: String(d['day']), n: Number(d['n']) })),
          days,
          now,
        ),
      },
      runs: {
        window: Number(rt['window'] ?? 0),
        prevWindow: Number(rt['prev_window'] ?? 0),
        failedWindow: Number(rt['failed_window'] ?? 0),
        failedPrevWindow: Number(rt['failed_prev_window'] ?? 0),
        prsWindow: Number(rt['prs_window'] ?? 0),
        costCentsWindow: Number(rt['cost_window'] ?? 0),
        daily: fillDays(
          (runDays as Array<Record<string, unknown>>).map((d) => ({ day: String(d['day']), n: Number(d['n']) })),
          days,
          now,
        ),
        failedDaily: fillDays(
          (runDays as Array<Record<string, unknown>>).map((d) => ({ day: String(d['day']), n: Number(d['failed']) })),
          days,
          now,
        ),
      },
      activity: {
        window: Number(ac['window'] ?? 0),
        prevWindow: Number(ac['prev_window'] ?? 0),
        costCentsWindow: Number(ac['cost_window'] ?? 0),
      },
      activeAccounts: Number(activeAccts[0]?.['n'] ?? 0),
      recentSignups: (recentSignups as Array<Record<string, unknown>>).map((r) => ({
        login: String(r['login']),
        createdAt: new Date(r['created_at'] as string),
        invitedBy: String(r['invited_by'] ?? ''),
      })),
      recentFailures: (failures as Array<Record<string, unknown>>).map(mapAdminRun),
      errorBuckets: [...buckets.entries()]
        .map(([code, n]) => ({ code, n }))
        .sort((x, y) => y.n - x.n),
    };
  }

  /**
   * The shared WHERE for the system-wide run list, so a page and the chip
   * counts beside it can never disagree about what is being looked at.
   *
   * There is no ownership term here, which is exactly what makes this file the
   * one that needs an admin check at its route.
   */
  private runWhere(q: AdminRunsQuery, filter: AdminRunFilter) {
    let w = this.sql`true`;
    if (filter === 'active') w = this.sql`${w} and r.status in ${this.sql(LIVE_STATUSES as string[])}`;
    if (filter === 'failed') w = this.sql`${w} and r.status in ${this.sql(BLOCKED_STATUSES as string[])}`;
    if (filter === 'prs') w = this.sql`${w} and r.pr_number is not null`;
    // Lane is a prefix on the model id: there is no lane column on runs, and
    // the scoped queries in ./stores.ts read it the same way.
    if (q.lane === 'claude') w = this.sql`${w} and r.model like 'claude%'`;
    if (q.lane === 'codex') w = this.sql`${w} and r.model not like 'claude%'`;
    if (q.installationIds) {
      w = q.installationIds.length
        ? this.sql`${w} and r.installation_id in ${this.sql(q.installationIds.map(String))}`
        : this.sql`${w} and false`;
    }
    if (q.repo) w = this.sql`${w} and lower(coalesce(n.full_name, 'repo:' || r.repo_id)) = ${q.repo.toLowerCase()}`;
    return w;
  }

  async runsPage(query: AdminRunsQuery): Promise<AdminRunsPage> {
    // An account that owns no installation must read as "no runs", never as "no
    // predicate"; the same rule the scoped store follows.
    if (query.installationIds && !query.installationIds.length) {
      return { rows: [], counts: zeroCounts(), next: null };
    }
    const limit = Math.max(0, query.limit);
    // A cursor whose id cannot be a key in this ledger names a position that
    // does not exist, so the honest answer is no rows. Dropping the predicate
    // would answer with the NEWEST rows, which is how a pager starts repeating.
    const before = query.before && UUID.test(query.before.id) ? query.before : null;
    const where = this.runWhere(query, query.filter);
    const paged = before
      ? this.sql`${where} and (r.created_at, r.id) < (${before.createdAt}, ${before.id}::uuid)`
      : where;
    if (query.before && !before) return { rows: [], counts: zeroCounts(), next: null };

    const [rows, counts] = await Promise.all([
      this.sql`
        select r.id, r.installation_id, r.issue_number, r.status, r.sub_phase, r.model,
               r.cost_cents, r.pr_number, r.pr_state, r.error_code, r.abort_reason,
               r.created_at, r.finished_at,
               coalesce(n.full_name, 'repo:' || r.repo_id) as repo
        from runs r left join repo_names n on n.repo_id = r.repo_id
        where ${paged}
        order by r.created_at desc, r.id desc
        limit ${limit + 1}`,
      // Counts are for the narrowing WITHOUT the filter, so every chip shows
      // what it would find rather than what the selected chip already found.
      this.sql`
        select
          count(*)::int as all,
          count(*) filter (where r.status in ${this.sql(LIVE_STATUSES as string[])})::int as active,
          count(*) filter (where r.status in ${this.sql(BLOCKED_STATUSES as string[])})::int as failed,
          count(*) filter (where r.pr_number is not null)::int as prs
        from runs r left join repo_names n on n.repo_id = r.repo_id
        where ${this.runWhere(query, 'all')}`,
    ]);

    const page = (rows as Array<Record<string, unknown>>).slice(0, limit).map(mapAdminRun);
    const last = page[page.length - 1];
    const c = counts[0] ?? {};
    return {
      rows: page,
      counts: {
        all: Number(c['all'] ?? 0),
        active: Number(c['active'] ?? 0),
        failed: Number(c['failed'] ?? 0),
        prs: Number(c['prs'] ?? 0),
      },
      next: rows.length > limit && last ? { createdAt: last.createdAt, id: last.id } : null,
    };
  }

  /**
   * All-time totals per account, both ledgers, in two grouped queries.
   *
   * The run half joins through installations_map because a run knows only the
   * installation that produced it; a run whose installation has no mapping has
   * no account to credit and is therefore absent here, which is the honest
   * answer rather than a row under an empty login. Both sides lower() their
   * login for the same reason the active-account union does.
   */
  async accountLedgers(): Promise<Map<string, AccountLedger>> {
    const [runs, acts] = await Promise.all([
      this.sql`
        select lower(m.account_login) as login,
               count(*)::int as runs,
               count(*) filter (where r.pr_number is not null)::int as prs,
               count(*) filter (where r.status in ${this.sql(BLOCKED_STATUSES as string[])})::int as failed,
               coalesce(sum(r.cost_cents), 0)::bigint as cost_cents,
               max(r.created_at) as last_at
        from runs r join installations_map m on m.installation_id = r.installation_id
        group by 1`,
      this.sql`
        select lower(account) as login,
               count(*)::int as n,
               coalesce(sum(cost_cents), 0)::bigint as cost_cents,
               max(created_at) as last_at
        from activity group by 1`,
    ]);

    const out = new Map<string, AccountLedger>();
    const at = (row: Record<string, unknown>) => (row['last_at'] ? new Date(row['last_at'] as string) : null);
    for (const r of runs as Array<Record<string, unknown>>) {
      out.set(String(r['login']), {
        runs: Number(r['runs'] ?? 0),
        prs: Number(r['prs'] ?? 0),
        failed: Number(r['failed'] ?? 0),
        costCents: Number(r['cost_cents'] ?? 0),
        lastActiveAt: at(r),
      });
    }
    for (const a of acts as Array<Record<string, unknown>>) {
      const login = String(a['login']);
      const prev = out.get(login) ?? { ...ZERO_LEDGER };
      const seen = at(a);
      out.set(login, {
        ...prev,
        // A review is work, and it is spend, but it is not a fix run: the runs
        // column counts fix runs only, as it does everywhere else.
        costCents: prev.costCents + Number(a['cost_cents'] ?? 0),
        lastActiveAt: latest(prev.lastActiveAt, seen),
      });
    }
    return out;
  }
}

/** The newer of two instants, either of which may be absent. */
function latest(a: Date | null, b: Date | null): Date | null {
  if (!a) return b;
  if (!b) return a;
  return a > b ? a : b;
}

function zeroCounts(): Record<AdminRunFilter, number> {
  return Object.fromEntries(ADMIN_RUN_FILTERS.map((f) => [f, 0])) as Record<AdminRunFilter, number>;
}

function mapAdminRun(r: Record<string, unknown>): AdminRunRow {
  return {
    id: String(r['id']),
    installationId: BigInt(String(r['installation_id'])),
    repo: String(r['repo'] ?? ''),
    issueNumber: Number(r['issue_number'] ?? 0),
    status: String(r['status'] ?? ''),
    subPhase: (r['sub_phase'] as string | null) ?? null,
    model: String(r['model'] ?? ''),
    costCents: Number(r['cost_cents'] ?? 0),
    prNumber: r['pr_number'] == null ? null : Number(r['pr_number']),
    prState: (r['pr_state'] as string | null) ?? null,
    // The orchestrator records a gateway abort in abort_reason and everything
    // else in error_code; the operator wants whichever one is set.
    errorCode: (r['error_code'] as string | null) ?? (r['abort_reason'] as string | null) ?? null,
    createdAt: new Date(r['created_at'] as string),
    finishedAt: r['finished_at'] ? new Date(r['finished_at'] as string) : null,
  };
}
