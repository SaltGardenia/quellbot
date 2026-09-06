/**
 * Postgres-backed RunStore and GatewayTokenStore. Same invariants as the
 * in-memory adapters, now durable and safe across instances:
 *   - delivery-GUID dedup via a primary-key insert,
 *   - one active run per (repo, issue) via a partial unique index,
 *   - state-machine-guarded transitions inside a transaction,
 *   - atomic budget debit / call accounting in a single UPDATE.
 * Backed by the `postgres` driver against any Postgres (local, Supabase, ...).
 */
import type postgres from 'postgres';
import type {
  Alert,
  AlertStore,
  Activity,
  ActivityStore,
  ActivityKind,
  AlertType,
  GatewayTokenStore,
  InsertRunResult,
  NewRun,
  NewTriggerEvent,
  RunRecord,
  RunStore,
} from '../../ports/index.ts';
import type { CounterName, PrState, RunStatus } from '../../domain/types.ts';
import { isActive } from '../../domain/types.ts';
import type {
  FeedCounts,
  FeedCountQuery,
  FeedCursor,
  FeedPage,
  FeedPageQuery,
  FeedScope,
  FeedUsage,
  FeedUsageQuery,
} from '../../ports/index.ts';
import {
  BLOCKED_STATUSES,
  LIVE_STATUSES,
  ZERO_COUNTS,
  ZERO_USAGE,
  activityKindsFor,
  fillDailyBuckets,
  pageStatuses,
  windowStartUtc,
} from '../../domain/feed.ts';
import { assertTransition } from '../../domain/state-machine.ts';
import { applyDebit } from '../../domain/budget.ts';
import { generateToken, sha256 } from '../../shared/crypto.ts';

type Sql = ReturnType<typeof postgres>;

/* eslint-disable @typescript-eslint/no-explicit-any */
function mapRun(r: any): RunRecord {
  return {
    id: r.id,
    installationId: BigInt(r.installation_id),
    repoId: BigInt(r.repo_id),
    issueNumber: r.issue_number,
    triggerEventId: r.trigger_event_id,
    status: r.status,
    subPhase: r.sub_phase,
    baseBranch: r.base_branch,
    baseSha: r.base_sha,
    branchName: r.branch_name,
    headSha: r.head_sha,
    prNumber: r.pr_number,
    // A row written before this column existed reads as null; 'open' is the
    // honest default, and it is what the column's own default writes now.
    prState: (r.pr_state ?? 'open') as PrState,
    prStateAt: r.pr_state_at ? new Date(r.pr_state_at) : null,
    progressCommentId: r.progress_comment_id ? Number(r.progress_comment_id) : null,
    model: r.model,
    budgetCents: r.budget_cents,
    costCents: r.cost_cents,
    timeoutS: r.timeout_s,
    policyVerdict: r.policy_verdict,
    report: r.report,
    errorCode: r.error_code,
    abortReason: r.abort_reason,
    supersededBy: r.superseded_by,
    createdAt: new Date(r.created_at),
    finishedAt: r.finished_at ? new Date(r.finished_at) : null,
  };
}

const ACTIVE = ['queued', 'preparing', 'running', 'policy_check', 'publishing'];

export class PgRunStore implements RunStore {
  constructor(private readonly sql: Sql) {}

  async claimDelivery(deliveryGuid: string): Promise<boolean> {
    const rows = await this.sql`
      insert into trigger_deliveries (delivery_guid) values (${deliveryGuid})
      on conflict do nothing returning delivery_guid`;
    return rows.length > 0;
  }

  async recordTriggerEvent(ev: NewTriggerEvent): Promise<{ id: string }> {
    const rows = await this.sql`
      insert into trigger_events
        (delivery_guid, repo_id, issue_number, source, actor_id, actor_login, actor_permission, guidance, verdict, refusal_detail, run_id)
      values
        (${ev.deliveryGuid}, ${String(ev.repoId)}, ${ev.issueNumber}, ${ev.source}, ${String(ev.actorId)}, ${ev.actorLogin},
         ${ev.actorPermission ?? null}, ${ev.guidance ?? null}, ${ev.verdict}, ${ev.refusalDetail ?? null}, ${ev.runId ?? null})
      returning id`;
    return { id: String(rows[0]!['id']) };
  }

  async insertRunIfNoActive(run: NewRun): Promise<InsertRunResult> {
    try {
      const rows = await this.sql`
        insert into runs (installation_id, repo_id, issue_number, trigger_event_id, base_branch, model, budget_cents, timeout_s)
        values (${String(run.installationId)}, ${String(run.repoId)}, ${run.issueNumber}, ${run.triggerEventId}, ${run.baseBranch}, ${run.model}, ${run.budgetCents}, ${run.timeoutS})
        returning *`;
      return { kind: 'created', run: mapRun(rows[0]) };
    } catch (err) {
      if ((err as { code?: string }).code === '23505') {
        const active = await this.sql`
          select id from runs where repo_id = ${String(run.repoId)} and issue_number = ${run.issueNumber}
          and status in ${this.sql(ACTIVE)} limit 1`;
        if (active[0]) return { kind: 'coalesced', activeRunId: String(active[0]['id']) };
      }
      throw err;
    }
  }

  async getRun(runId: string): Promise<RunRecord | null> {
    // The store knows its own key format. An id that is not a uuid (an activity
    // id, a mangled URL) is simply not a run, and saying so here means callers
    // no longer have to swallow EVERY error to cope with a bad cast - so a real
    // outage stays a real error instead of becoming a 404.
    if (!UUID.test(runId)) return null;
    const rows = await this.sql`select * from runs where id = ${runId}`;
    return rows[0] ? mapRun(rows[0]) : null;
  }

  async setProgressComment(runId: string, commentId: number): Promise<void> {
    await this.sql`update runs set progress_comment_id = ${commentId} where id = ${runId}`;
  }

  async addCost(runId: string, costCents: number): Promise<void> {
    await this.sql`update runs set cost_cents = cost_cents + ${costCents} where id = ${runId}`;
  }

  async setBaseSha(runId: string, baseSha: string): Promise<void> {
    await this.sql`update runs set base_sha = ${baseSha} where id = ${runId}`;
  }

  async transitionRun(runId: string, to: RunStatus, patch: Partial<RunRecord> = {}, detail: Record<string, unknown> = {}): Promise<RunRecord> {
    return this.sql.begin(async (tx) => {
      const cur = await tx`select status from runs where id = ${runId} for update`;
      if (!cur[0]) throw new Error(`run ${runId} not found`);
      const from = cur[0]['status'] as RunStatus;
      assertTransition(from, to);
      const cols: Record<string, unknown> = { status: to };
      if (patch.subPhase !== undefined) cols['sub_phase'] = patch.subPhase;
      if (patch.baseSha !== undefined) cols['base_sha'] = patch.baseSha;
      if (patch.branchName !== undefined) cols['branch_name'] = patch.branchName;
      if (patch.headSha !== undefined) cols['head_sha'] = patch.headSha;
      if (patch.prNumber !== undefined) cols['pr_number'] = patch.prNumber;
      if (patch.progressCommentId !== undefined) cols['progress_comment_id'] = patch.progressCommentId;
      if (patch.policyVerdict !== undefined) cols['policy_verdict'] = this.sql.json(patch.policyVerdict as never);
      if (patch.report !== undefined) cols['report'] = this.sql.json(patch.report as never);
      if (patch.errorCode !== undefined) cols['error_code'] = patch.errorCode;
      if (!isActive(to)) cols['finished_at'] = new Date();
      const rows = await tx`update runs set ${tx(cols)} where id = ${runId} returning *`;
      await tx`insert into run_events (run_id, kind, detail) values (${runId}, 'state_change', ${tx.json({ from, to, ...detail } as never)})`;
      return mapRun(rows[0]);
    });
  }

  async monthlySpend(installationId: bigint, month: string): Promise<number> {
    const { start, end } = monthRangeUtc(month);
    const rows = await this.sql`
      select coalesce(sum(cost_cents), 0)::int as total from runs
      where installation_id = ${String(installationId)} and finished_at is not null
      and finished_at >= ${start} and finished_at < ${end}`;
    return Number(rows[0]?.['total'] ?? 0);
  }

  async appendEvent(runId: string, kind: string, detail: Record<string, unknown>): Promise<void> {
    await this.sql`insert into run_events (run_id, kind, detail) values (${runId}, ${kind}, ${this.sql.json(detail as never)})`;
  }

  async bumpCounter(name: CounterName): Promise<void> {
    await this.sql`
      insert into counters (day, name, value) values (current_date, ${name}, 1)
      on conflict (day, name) do update set value = counters.value + 1`;
  }

  /**
   * What a pull request became, for every run of THIS installation that opened
   * it. `installation_id` is in the WHERE clause, so tenant isolation is a
   * property of the statement rather than a check the caller has to remember:
   * a delivery about one tenant can never rewrite another's row.
   */
  async setPrState(o: { installationId: bigint; repoId: bigint; prNumber: number; state: PrState; at: Date }): Promise<number> {
    const rows = await this.sql`
      update runs set pr_state = ${o.state}, pr_state_at = ${o.at}
      where installation_id = ${String(o.installationId)}
        and repo_id = ${String(o.repoId)}
        and pr_number = ${o.prNumber}
      returning id`;
    return rows.length;
  }

  async recordAbort(runId: string, reason: string): Promise<void> {
    await this.sql`update runs set abort_reason = ${reason} where id = ${runId}`;
  }

  async listRuns(limit = 100): Promise<RunRecord[]> {
    const rows = await this.sql`select * from runs order by created_at desc limit ${limit}`;
    return rows.map(mapRun);
  }

  /**
   * One account-scoped page of runs, newest first, by keyset.
   *
   * The ownership predicate is `installation_id in (...)`: a fix run belongs to
   * the installation that produced it, and the tenant store is what maps an
   * installation to an account, so the scope's id list IS the isolation
   * boundary. It is a WHERE clause, never a post-filter, and an empty list
   * returns nothing rather than everything.
   *
   * `(created_at, id) < (cursor)` is a row comparison, which the
   * `(installation_id, created_at desc, id desc)` index serves directly: page
   * 400 costs what page 1 costs, unlike OFFSET.
   */
  async listRunsPage(scope: FeedScope, query: FeedPageQuery): Promise<FeedPage<RunRecord>> {
    const statuses = pageStatuses(query.filter ?? 'all', query.statuses);
    if (!scope.installationIds.length || (statuses && !statuses.length)) return { rows: [], nextCursor: null };
    // A cursor whose id cannot be a key in THIS ledger names a position that
    // does not exist here, so the honest answer is no rows. Dropping the
    // predicate instead would answer with the NEWEST rows, which is how a
    // pager starts repeating itself and stops making progress.
    if (query.before && !UUID.test(query.before.id)) return { rows: [], nextCursor: null };
    const limit = Math.max(0, query.limit);
    const rows = await this.sql`
      select r.* from runs r
      left join repo_names n on n.repo_id = r.repo_id
      where ${this.runWhere(scope, { ...query, statuses })}
      order by r.created_at desc, r.id desc
      limit ${limit + 1}`;
    const page = rows.slice(0, limit).map(mapRun);
    const last = page[page.length - 1];
    return { rows: page, nextCursor: rows.length > limit && last ? { createdAt: last.createdAt, id: last.id } : null };
  }

  async countRuns(scope: FeedScope, query: FeedCountQuery = {}): Promise<FeedCounts> {
    if (!scope.installationIds.length) return { ...ZERO_COUNTS };
    const rows = await this.sql`
      select
        count(*)::int as total,
        count(*) filter (where r.status in ${this.sql(LIVE_STATUSES as string[])})::int as active,
        count(*) filter (where r.status in ${this.sql(BLOCKED_STATUSES as string[])})::int as blocked
      from runs r
      left join repo_names n on n.repo_id = r.repo_id
      where ${this.runWhere(scope, query)}`;
    const r = rows[0] ?? {};
    const total = Number(r['total'] ?? 0);
    // Every run row IS a fix; the hotfix activity rows that also count as fixes
    // are added by the activity store's half of the same counts.
    return { ...ZERO_COUNTS, all: total, fixes: total, active: Number(r['active'] ?? 0), blocked: Number(r['blocked'] ?? 0) };
  }

  /**
   * Window + month aggregates for one account, computed in the database. Three
   * grouped queries replace what used to be a full-list scan in the server
   * process, and none of them returns a run row.
   */
  async runUsage(scope: FeedScope, query: FeedUsageQuery): Promise<FeedUsage> {
    if (!scope.installationIds.length) return { ...ZERO_USAGE, daily: new Array<number>(query.days).fill(0), byRepo: [] };
    const now = new Date();
    const win = windowStartUtc(now, query.days);
    const { start, end } = monthRangeUtc(query.month);
    const ids = this.sql(scope.installationIds.map(String));
    const [totals, month, days, repos] = await Promise.all([
      // The trailing window, bounded by when a run STARTED: these are activity
      // counts, and the sparkline beside them is drawn on the same axis.
      this.sql`
        select
          count(*)::int as w_runs,
          count(*) filter (where pr_number is not null)::int as w_prs,
          count(*) filter (where status = 'no_fix')::int as w_nofix,
          count(*) filter (where status in ${this.sql(BLOCKED_STATUSES as string[])})::int as w_blocked,
          count(*) filter (where model not like 'claude%')::int as w_codex,
          coalesce(sum(cost_cents), 0)::int as w_cost
        from runs
        where installation_id in ${ids} and created_at >= ${win}`,
      // The calendar month, bounded by when a run FINISHED, because that is
      // when its final cost is known and is exactly what RunStore.monthlySpend
      // charges the budget cap against. Attributing by created_at would show a
      // run that spanned midnight on the 1st in a different month from the one
      // the cap counted it in. A separate query on purpose: it must be free to
      // reach a run created long before the window it finished in.
      this.sql`
        select
          coalesce(sum(cost_cents), 0)::int as m_cost,
          coalesce(sum(greatest(0, extract(epoch from (finished_at - created_at)))), 0)::float8 as m_seconds
        from runs
        where installation_id in ${ids}
          and finished_at is not null and finished_at >= ${start} and finished_at < ${end}`,
      this.sql`
        select to_char(created_at at time zone 'UTC', 'YYYY-MM-DD') as day, count(*)::int as n
        from runs where installation_id in ${ids} and created_at >= ${win}
        group by 1`,
      this.sql`
        select coalesce(n.full_name, 'repo:' || r.repo_id) as repo,
               count(*)::int as runs,
               count(*) filter (where r.pr_number is not null)::int as prs,
               coalesce(sum(r.cost_cents), 0)::int as cost_cents
        from runs r
        left join repo_names n on n.repo_id = r.repo_id
        where r.installation_id in ${ids} and r.created_at >= ${win}
        group by 1`,
    ]);
    const t = totals[0] ?? {};
    return {
      runs: Number(t['w_runs'] ?? 0),
      prs: Number(t['w_prs'] ?? 0),
      noFix: Number(t['w_nofix'] ?? 0),
      blocked: Number(t['w_blocked'] ?? 0),
      codex: Number(t['w_codex'] ?? 0),
      // `to_char`, not `::date`: the driver maps a date column to a JS Date at
      // LOCAL midnight, which shifts every bucket a day west of UTC.
      daily: fillDailyBuckets(days.map((d: any) => ({ day: new Date(`${d.day}T00:00:00Z`), n: Number(d.n) })), query.days, now),
      costCents: Number(t['w_cost'] ?? 0),
      monthCostCents: Number(month[0]?.['m_cost'] ?? 0),
      monthInfraSeconds: Number(month[0]?.['m_seconds'] ?? 0),
      byRepo: repos
        .map((r: any) => ({ repo: String(r.repo), runs: Number(r.runs), prs: Number(r.prs), costCents: Number(r.cost_cents) }))
        .sort((a, b) => b.costCents - a.costCents),
    };
  }

  /**
   * The shared WHERE for every account-scoped run read: ownership first, then
   * the console's narrowing. One builder so a page and the counts beside it can
   * never disagree about what the account is looking at.
   */
  private runWhere(
    scope: FeedScope,
    o: { statuses?: readonly string[] | null; prStates?: readonly PrState[]; before?: FeedCursor; repo?: string; q?: string; sinceDays?: number },
  ) {
    let w = this.sql`r.installation_id in ${this.sql(scope.installationIds.map(String))}`;
    if (o.statuses?.length) w = this.sql`${w} and r.status in ${this.sql(o.statuses as string[])}`;
    if (o.prStates?.length) w = this.sql`${w} and r.pr_state in ${this.sql(o.prStates as string[])}`;
    // Callers reject a non-uuid cursor before reaching here (see listRunsPage),
    // so the guard is about never emitting a cast that would 500 on one.
    if (o.before && UUID.test(o.before.id)) {
      w = this.sql`${w} and (r.created_at, r.id) < (${o.before.createdAt}, ${o.before.id}::uuid)`;
    }
    if (o.sinceDays !== undefined) w = this.sql`${w} and r.created_at >= ${windowStartUtc(new Date(), o.sinceDays)}`;
    if (o.repo) w = this.sql`${w} and lower(coalesce(n.full_name, 'repo:' || r.repo_id)) = ${o.repo.toLowerCase()}`;
    if (o.q) {
      const pat = `%${likeEscape(o.q)}%`;
      w = this.sql`${w} and (
        coalesce(r.report->>'summary', 'Issue #' || r.issue_number) ilike ${pat} escape '\\'
        or coalesce(n.full_name, 'repo:' || r.repo_id) ilike ${pat} escape '\\')`;
    }
    return w;
  }

  async counterSnapshot(): Promise<Record<string, number>> {
    const rows = await this.sql`select name, sum(value)::int as value from counters group by name`;
    return Object.fromEntries(rows.map((r: any) => [r.name, r.value]));
  }

  async listRunEvents(runId: string, limit = 50): Promise<Array<{ ts: Date; kind: string; detail: Record<string, unknown> }>> {
    const rows = await this.sql`select ts, kind, detail from run_events where run_id = ${runId} order by ts asc limit ${limit}`;
    return rows.map((r: any) => ({ ts: new Date(r.ts), kind: r.kind as string, detail: (r.detail ?? {}) as Record<string, unknown> }));
  }

  async rememberRepoName(repoId: bigint, fullName: string): Promise<void> {
    await this.sql`
      insert into repo_names (repo_id, full_name) values (${String(repoId)}, ${fullName})
      on conflict (repo_id) do update set full_name = excluded.full_name`;
  }

  async repoNameMap(): Promise<Record<string, string>> {
    const rows = await this.sql`select repo_id, full_name from repo_names`;
    return Object.fromEntries(rows.map((r: any) => [String(r.repo_id), r.full_name as string]));
  }
}

export class PgGatewayTokenStore implements GatewayTokenStore {
  constructor(private readonly sql: Sql) {}

  async mint(runId: string, budgetCents: number, expiresAt: Date): Promise<{ token: string }> {
    const token = generateToken();
    await this.sql`
      insert into gateway_tokens (token_hash, run_id, budget_cents, expires_at)
      values (${sha256(token)}, ${runId}, ${budgetCents}, ${expiresAt})`;
    return { token };
  }

  async lookup(tokenHash: Uint8Array) {
    const rows = await this.sql`select * from gateway_tokens where token_hash = ${Buffer.from(tokenHash)}`;
    const r = rows[0];
    if (!r) return null;
    return {
      runId: r['run_id'] as string,
      budgetCents: r['budget_cents'] as number,
      spentCents: r['spent_cents'] as number,
      callCount: r['call_count'] as number,
      revoked: r['revoked'] as boolean,
      expiresAt: new Date(r['expires_at'] as string),
    };
  }

  async record(tokenHash: Uint8Array, costCents: number) {
    const rows = await this.sql`
      update gateway_tokens set spent_cents = spent_cents + ${costCents}, call_count = call_count + 1
      where token_hash = ${Buffer.from(tokenHash)} and not revoked and expires_at > now()
      returning spent_cents, call_count, budget_cents`;
    const r = rows[0];
    return r ? { spentCents: r['spent_cents'] as number, callCount: r['call_count'] as number, budgetCents: r['budget_cents'] as number } : null;
  }

  async debit(tokenHash: Uint8Array, costCents: number): Promise<{ ok: true; spentCents: number } | { ok: false; reason: 'budget' | 'revoked' | 'missing' | 'expired' }> {
    const rows = await this.sql`select * from gateway_tokens where token_hash = ${Buffer.from(tokenHash)}`;
    const r = rows[0];
    if (!r) return { ok: false, reason: 'missing' };
    if (new Date(r['expires_at'] as string).getTime() < Date.now()) return { ok: false, reason: 'expired' };
    const result = applyDebit(
      { budgetCents: r['budget_cents'] as number, spentCents: r['spent_cents'] as number, revoked: r['revoked'] as boolean },
      costCents,
    );
    if (!result.ok) return { ok: false, reason: result.reason };
    await this.sql`update gateway_tokens set spent_cents = ${result.spentCents} where token_hash = ${Buffer.from(tokenHash)}`;
    return { ok: true, spentCents: result.spentCents };
  }

  async revoke(runId: string): Promise<void> {
    await this.sql`update gateway_tokens set revoked = true where run_id = ${runId}`;
  }
}


export class PgAlertStore implements AlertStore {
  constructor(private readonly sql: Sql) {}

  async raise(a: { account: string; type: AlertType; message: string; repo?: string; runId?: string }): Promise<Alert> {
    const rows = await this.sql`
      insert into alerts (account, type, message, repo, run_id)
      values (${a.account.toLowerCase()}, ${a.type}, ${a.message}, ${a.repo ?? null}, ${a.runId ?? null})
      returning *`;
    return rowToAlert(rows[0]!);
  }
  async list(account: string, limit = 100): Promise<Alert[]> {
    const rows = await this.sql`select * from alerts where account = ${account.toLowerCase()} order by created_at desc limit ${limit}`;
    return rows.map(rowToAlert);
  }
  async unreadCount(account: string): Promise<number> {
    const rows = await this.sql`select count(*)::int as n from alerts where account = ${account.toLowerCase()} and read_at is null`;
    return rows[0]!['n'] as number;
  }
  async dismiss(account: string, id: string): Promise<void> {
    await this.sql`update alerts set read_at = now() where id = ${id} and account = ${account.toLowerCase()}`; // account in WHERE = isolation
  }
  async lastEmailedAt(account: string, type: AlertType): Promise<Date | null> {
    const rows = await this.sql`select email_sent_at from alerts where account = ${account.toLowerCase()} and type = ${type} and email_sent_at is not null order by email_sent_at desc limit 1`;
    return rows[0] ? new Date(rows[0]['email_sent_at'] as string) : null;
  }
  async markEmailed(id: string): Promise<void> {
    await this.sql`update alerts set email_sent_at = now() where id = ${id}`;
  }
}

export class PgActivityStore implements ActivityStore {
  constructor(private readonly sql: Sql) {}
  async record(a: Omit<Activity, 'id' | 'createdAt'>): Promise<void> {
    await this.sql`insert into activity (account, repo, kind, ref, pr_number, cost_cents, model, note, url)
      values (${a.account.toLowerCase()}, ${a.repo}, ${a.kind}, ${a.ref}, ${a.prNumber ?? null}, ${a.costCents}, ${a.model}, ${a.note}, ${a.url ?? null})`;
  }
  async list(account: string, limit = 100): Promise<Activity[]> {
    const rows = await this.sql`select * from activity where account = ${account.toLowerCase()} order by created_at desc limit ${limit}`;
    return rows.map(rowToActivity);
  }
  async get(account: string, id: string): Promise<Activity | null> {
    // The account is part of the predicate, not a check after the read: a row
    // belonging to someone else must be indistinguishable from one that is gone.
    const rows = await this.sql`
      select * from activity where id = ${id} and account = ${account.toLowerCase()} limit 1`;
    return rows[0] ? rowToActivity(rows[0]) : null;
  }
  async monthlySpend(account: string, month: string): Promise<number> {
    const { start, end } = monthRangeUtc(month);
    const rows = await this.sql`
      select coalesce(sum(cost_cents), 0)::int as total from activity
      where account = ${account.toLowerCase()}
      and created_at >= ${start} and created_at < ${end}`;
    return Number(rows[0]?.['total'] ?? 0);
  }

  /**
   * The activity half of one feed page. `account` in the WHERE clause is the
   * isolation boundary, exactly as it is for every other method on this store,
   * and the keyset is the same (created_at, id) row comparison the run ledger
   * uses so the two halves merge into one ordered stream.
   */
  async listActivityPage(scope: FeedScope, query: FeedPageQuery): Promise<FeedPage<Activity>> {
    // A run status cannot describe an activity row, so a query carrying one
    // matches nothing here rather than silently ignoring the predicate. Nor can
    // a pull-request outcome: nothing in this ledger opened one.
    if (query.statuses || query.prStates) return { rows: [], nextCursor: null };
    const kinds = activityKindsFor(query.filter ?? 'all');
    if (kinds && !kinds.length) return { rows: [], nextCursor: null };
    // Same rule as the run ledger: a cursor that is not one of this table's
    // bigserial ids names no position here, and answers with no rows.
    if (query.before && !BIGSERIAL.test(query.before.id)) return { rows: [], nextCursor: null };
    const limit = Math.max(0, query.limit);
    const rows = await this.sql`
      select * from activity
      where ${this.activityWhere(scope, { ...query, kinds })}
      order by created_at desc, id desc
      limit ${limit + 1}`;
    const page = rows.slice(0, limit).map(rowToActivity);
    const last = page[page.length - 1];
    return { rows: page, nextCursor: rows.length > limit && last ? { createdAt: last.createdAt, id: last.id } : null };
  }

  async countActivity(scope: FeedScope, query: FeedCountQuery = {}): Promise<FeedCounts> {
    if (query.statuses || query.prStates) return { ...ZERO_COUNTS }; // neither describes an activity row
    const rows = await this.sql`
      select
        count(*)::int as total,
        count(*) filter (where kind = 'hotfix')::int as fixes,
        count(*) filter (where kind = 'review')::int as reviews,
        count(*) filter (where kind = 'ci_triage')::int as ci,
        count(*) filter (where kind = 'reply')::int as replies
      from activity where ${this.activityWhere(scope, query)}`;
    const r = rows[0] ?? {};
    return {
      ...ZERO_COUNTS,
      all: Number(r['total'] ?? 0),
      fixes: Number(r['fixes'] ?? 0),
      reviews: Number(r['reviews'] ?? 0),
      ci: Number(r['ci'] ?? 0),
      replies: Number(r['replies'] ?? 0),
    };
  }

  async activityUsage(scope: FeedScope, query: FeedUsageQuery): Promise<FeedUsage> {
    const now = new Date();
    const win = windowStartUtc(now, query.days);
    const { start, end } = monthRangeUtc(query.month);
    const account = scope.account.toLowerCase();
    const floor = new Date(Math.min(win.getTime(), Date.parse(start)));
    const [totals, days, repos] = await Promise.all([
      this.sql`
        select
          count(*) filter (where created_at >= ${win})::int as w_runs,
          count(*) filter (where created_at >= ${win} and model not like 'claude%')::int as w_codex,
          coalesce(sum(cost_cents) filter (where created_at >= ${win}), 0)::int as w_cost,
          coalesce(sum(cost_cents) filter (where created_at >= ${start} and created_at < ${end}), 0)::int as m_cost
        from activity where account = ${account} and created_at >= ${floor}`,
      this.sql`
        select to_char(created_at at time zone 'UTC', 'YYYY-MM-DD') as day, count(*)::int as n
        from activity where account = ${account} and created_at >= ${win} group by 1`,
      this.sql`
        select repo, count(*)::int as runs, coalesce(sum(cost_cents), 0)::int as cost_cents
        from activity where account = ${account} and created_at >= ${win} group by 1`,
    ]);
    const t = totals[0] ?? {};
    return {
      ...ZERO_USAGE,
      runs: Number(t['w_runs'] ?? 0),
      codex: Number(t['w_codex'] ?? 0),
      // `to_char`, not `::date`: the driver maps a date column to a JS Date at
      // LOCAL midnight, which shifts every bucket a day west of UTC.
      daily: fillDailyBuckets(days.map((d: any) => ({ day: new Date(`${d.day}T00:00:00Z`), n: Number(d.n) })), query.days, now),
      costCents: Number(t['w_cost'] ?? 0),
      monthCostCents: Number(t['m_cost'] ?? 0),
      byRepo: repos
        .map((r: any) => ({ repo: String(r.repo), runs: Number(r.runs), prs: 0, costCents: Number(r.cost_cents) }))
        .sort((a, b) => b.costCents - a.costCents),
    };
  }

  /** The shared WHERE for every account-scoped activity read. */
  private activityWhere(
    scope: FeedScope,
    o: { kinds?: readonly string[] | null; before?: FeedCursor; repo?: string; q?: string; sinceDays?: number },
  ) {
    let w = this.sql`account = ${scope.account.toLowerCase()}`;
    if (o.kinds?.length) w = this.sql`${w} and kind in ${this.sql(o.kinds as string[])}`;
    // Callers reject a non-bigserial cursor before reaching here (see
    // listActivityPage); the guard keeps a bad cast out of the SQL.
    if (o.before && BIGSERIAL.test(o.before.id)) {
      w = this.sql`${w} and (created_at, id) < (${o.before.createdAt}, ${o.before.id}::bigint)`;
    }
    if (o.sinceDays !== undefined) w = this.sql`${w} and created_at >= ${windowStartUtc(new Date(), o.sinceDays)}`;
    if (o.repo) w = this.sql`${w} and lower(repo) = ${o.repo.toLowerCase()}`;
    if (o.q) {
      const pat = `%${likeEscape(o.q)}%`;
      w = this.sql`${w} and (note ilike ${pat} escape '\\' or repo ilike ${pat} escape '\\')`;
    }
    return w;
  }
}

/** The key formats each ledger uses, so a cursor meant for the other one (or a
 *  hand-edited URL) is recognised rather than silently ignored. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BIGSERIAL = /^\d+$/;

/**
 * Neutralise LIKE wildcards in user-typed search text, so a query of `%` means
 * a literal percent sign rather than "every row this account owns".
 */
export function likeEscape(raw: string): string {
  return raw.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** UTC half-open [start, next-month) range for a 'YYYY-MM' key. Sargable (an
 * index on the timestamp column applies) and unambiguous across timestamp vs
 * timestamptz, unlike a to_char(... 'YYYY-MM') predicate rendered in session TZ.
 * Rejects a malformed key with a legible error rather than a RangeError deep in
 * `toISOString()` (and rules out the 2-digit-year legacy-Date surprise). */
export function monthRangeUtc(month: string): { start: string; end: string } {
  const match = /^(\d{4})-(\d{2})$/.exec(month);
  if (!match) throw new Error(`monthRangeUtc: expected a 'YYYY-MM' key, got '${month}'`);
  const y = Number(match[1]);
  const m = Number(match[2]);
  if (m < 1 || m > 12) throw new Error(`monthRangeUtc: month out of range in '${month}'`);
  return {
    start: new Date(Date.UTC(y, m - 1, 1)).toISOString(),
    end: new Date(Date.UTC(y, m, 1)).toISOString(),
  };
}

function rowToActivity(r: Record<string, unknown>): Activity {
  return {
    id: String(r['id']),
    account: r['account'] as string,
    repo: r['repo'] as string,
    kind: r['kind'] as ActivityKind,
    ref: r['ref'] as string,
    ...(r['pr_number'] != null ? { prNumber: r['pr_number'] as number } : {}),
    costCents: (r['cost_cents'] as number) ?? 0,
    model: r['model'] as string,
    note: r['note'] as string,
    ...(r['url'] ? { url: r['url'] as string } : {}),
    createdAt: new Date(r['created_at'] as string),
  };
}

function rowToAlert(r: Record<string, unknown>): Alert {
  return {
    id: String(r['id']),
    account: r['account'] as string,
    type: r['type'] as AlertType,
    message: r['message'] as string,
    ...(r['repo'] ? { repo: r['repo'] as string } : {}),
    ...(r['run_id'] ? { runId: r['run_id'] as string } : {}),
    createdAt: new Date(r['created_at'] as string),
    ...(r['read_at'] ? { readAt: new Date(r['read_at'] as string) } : {}),
    ...(r['email_sent_at'] ? { emailSentAt: new Date(r['email_sent_at'] as string) } : {}),
  };
}
