/**
 * In-memory implementations of RunStore and GatewayTokenStore. These are real,
 * correct adapters (used by tests and by `dev` mode before Postgres is wired),
 * and they encode the same invariants the Postgres adapter must enforce:
 * delivery-GUID dedup, one active run per (repo, issue), state-machine-guarded
 * transitions, and an atomic budget debit.
 */
import type {
  Alert,
  AlertStore,
  AlertType,
  Activity,
  ActivityStore,
  GatewayTokenStore,
  InsertRunResult,
  NewRun,
  NewTriggerEvent,
  RunRecord,
  RunStore,
} from '../../ports/index.ts';
import type { ActivityKind, CounterName, PrState, RunStatus } from '../../domain/types.ts';
import { isActive } from '../../domain/types.ts';
import type {
  FeedCounts,
  FeedCountQuery,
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
  compareNewestFirst,
  dailyBuckets,
  isBeforeCursor,
  isCodexModel,
  matchesQuery,
  pageStatuses,
  takePage,
  windowStartUtc,
} from '../../domain/feed.ts';
import { assertTransition } from '../../domain/state-machine.ts';
import { applyDebit } from '../../domain/budget.ts';
import { sha256Hex, generateToken } from '../../shared/crypto.ts';
import type { Clock } from '../../ports/index.ts';

interface RunEvent {
  ts: Date;
  kind: string;
  detail: Record<string, unknown>;
}

/** The key formats each in-memory ledger mints, so a cursor meant for the other
 *  one is recognised rather than silently ignored (mirrors the uuid/bigserial
 *  split the Postgres adapter enforces). */
const RUN_ID = /^run_\d+$/;
const ACTIVITY_ID = /^a\d+$/;

/** Calendar month key 'YYYY-MM' (UTC), the key spend is reported against. */
function utcMonthKey(d: Date): string {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** Wall-clock seconds a run took; 0 while it is still going. */
function runSeconds(r: RunRecord): number {
  if (!r.finishedAt) return 0;
  return Math.max(0, (r.finishedAt.getTime() - r.createdAt.getTime()) / 1000);
}

export class MemoryRunStore implements RunStore {
  private seq = 0;
  private readonly claimedDeliveries = new Set<string>();
  private readonly triggerEvents = new Map<string, NewTriggerEvent>();
  private readonly runs = new Map<string, RunRecord>();
  private readonly activeKey = new Map<string, string>(); // `${repoId}:${issue}` -> runId
  private readonly events = new Map<string, RunEvent[]>();
  private readonly repoNames = new Map<string, string>();
  readonly counters = new Map<CounterName, number>();

  constructor(private readonly clock: Clock) {}

  private id(prefix: string): string {
    this.seq += 1;
    return `${prefix}_${this.seq}`;
  }

  async claimDelivery(deliveryGuid: string): Promise<boolean> {
    if (this.claimedDeliveries.has(deliveryGuid)) return false;
    this.claimedDeliveries.add(deliveryGuid);
    return true;
  }

  async recordTriggerEvent(ev: NewTriggerEvent): Promise<{ id: string }> {
    const id = this.id('te');
    this.triggerEvents.set(id, ev);
    return { id };
  }

  async insertRunIfNoActive(run: NewRun): Promise<InsertRunResult> {
    const key = `${run.repoId}:${run.issueNumber}`;
    const active = this.activeKey.get(key);
    if (active) return { kind: 'coalesced', activeRunId: active };
    const id = this.id('run');
    const record: RunRecord = {
      id,
      installationId: run.installationId,
      repoId: run.repoId,
      issueNumber: run.issueNumber,
      triggerEventId: run.triggerEventId,
      status: 'queued',
      subPhase: null,
      baseBranch: run.baseBranch,
      baseSha: null,
      branchName: null,
      headSha: null,
      prNumber: null,
      prState: 'open',
      prStateAt: null,
      progressCommentId: null,
      model: run.model,
      budgetCents: run.budgetCents,
      costCents: 0,
      timeoutS: run.timeoutS,
      policyVerdict: null,
      report: null,
      errorCode: null,
      abortReason: null,
      supersededBy: null,
      createdAt: this.clock.now(),
      finishedAt: null,
    };
    this.runs.set(id, record);
    this.activeKey.set(key, id);
    this.events.set(id, []);
    return { kind: 'created', run: structuredClone(record) };
  }

  async getRun(runId: string): Promise<RunRecord | null> {
    const r = this.runs.get(runId);
    return r ? structuredClone(r) : null;
  }

  async setProgressComment(runId: string, commentId: number): Promise<void> {
    const r = this.mustGet(runId);
    r.progressCommentId = commentId;
  }

  async addCost(runId: string, costCents: number): Promise<void> {
    const r = this.mustGet(runId);
    r.costCents += costCents;
  }

  async setBaseSha(runId: string, baseSha: string): Promise<void> {
    const r = this.mustGet(runId);
    r.baseSha = baseSha;
  }

  async transitionRun(
    runId: string,
    to: RunStatus,
    patch: Partial<RunRecord> = {},
    detail: Record<string, unknown> = {},
  ): Promise<RunRecord> {
    const r = this.mustGet(runId);
    assertTransition(r.status, to);
    const from = r.status;
    Object.assign(r, patch, { status: to });
    if (!isActive(to)) {
      r.finishedAt = this.clock.now();
      this.activeKey.delete(`${r.repoId}:${r.issueNumber}`);
    }
    this.events.get(runId)!.push({ ts: this.clock.now(), kind: 'state_change', detail: { from, to, ...detail } });
    return structuredClone(r);
  }

  async monthlySpend(installationId: bigint, month: string): Promise<number> {
    let total = 0;
    for (const r of this.runs.values()) {
      if (r.installationId !== installationId || !r.finishedAt) continue;
      if (utcMonthKey(r.finishedAt) === month) total += r.costCents;
    }
    return total;
  }

  async appendEvent(runId: string, kind: string, detail: Record<string, unknown>): Promise<void> {
    this.events.get(runId)?.push({ ts: this.clock.now(), kind, detail });
  }

  async bumpCounter(name: CounterName): Promise<void> {
    this.counters.set(name, (this.counters.get(name) ?? 0) + 1);
  }

  /**
   * Parity with the Postgres adapter: the installation is part of the match, so
   * a delivery about one tenant's pull request cannot rewrite another tenant's
   * row even when the repo id and PR number are identical.
   */
  async setPrState(o: { installationId: bigint; repoId: bigint; prNumber: number; state: PrState; at: Date }): Promise<number> {
    let n = 0;
    for (const r of this.runs.values()) {
      if (r.installationId !== o.installationId || r.repoId !== o.repoId || r.prNumber !== o.prNumber) continue;
      r.prState = o.state;
      r.prStateAt = o.at;
      n += 1;
    }
    return n;
  }

  async recordAbort(runId: string, reason: string): Promise<void> {
    const r = this.runs.get(runId);
    if (r) r.abortReason = reason;
  }

  async listRuns(limit = 100): Promise<RunRecord[]> {
    return [...this.runs.values()]
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, limit)
      .map((r) => structuredClone(r));
  }

  /**
   * One account-scoped page of runs. Mirrors the Postgres keyset query: the
   * ownership predicate (installation ids) is part of the query, never a filter
   * applied to a system-wide list, so an account can never observe another's
   * rows even by exhausting the pages.
   */
  async listRunsPage(scope: FeedScope, query: FeedPageQuery): Promise<FeedPage<RunRecord>> {
    const statuses = pageStatuses(query.filter ?? 'all', query.statuses);
    if (statuses && statuses.length === 0) return { rows: [], nextCursor: null };
    // Parity with the Postgres adapter: a cursor whose id cannot be a key in
    // this ledger names a position that does not exist here, so it matches no
    // rows. Ignoring it would answer with the NEWEST rows and make the pager
    // repeat itself.
    if (query.before && !RUN_ID.test(query.before.id)) return { rows: [], nextCursor: null };
    const matched = this.scoped(scope)
      .filter((r) => !statuses || statuses.includes(r.status))
      .filter((r) => !query.prStates || query.prStates.includes(r.prState))
      .filter((r) => this.matches(r, query.repo, query.q))
      .filter((r) => isBeforeCursor(r, query.before))
      .sort(compareNewestFirst);
    const page = takePage(matched, query.limit);
    return { rows: page.rows.map((r) => structuredClone(r)), nextCursor: page.nextCursor };
  }

  async countRuns(scope: FeedScope, query: FeedCountQuery = {}): Promise<FeedCounts> {
    const since = query.sinceDays === undefined ? null : windowStartUtc(this.clock.now(), query.sinceDays);
    const rows = this.scoped(scope)
      .filter((r) => !query.statuses || query.statuses.includes(r.status))
      .filter((r) => !query.prStates || query.prStates.includes(r.prState))
      .filter((r) => this.matches(r, query.repo, query.q))
      .filter((r) => !since || r.createdAt >= since);
    const n = (fn: (r: RunRecord) => boolean) => rows.filter(fn).length;
    // Every run row IS a fix, so 'all' and 'fixes' agree here; the hotfix
    // activity rows that also count as fixes are added by the activity store.
    return {
      ...ZERO_COUNTS,
      all: rows.length,
      fixes: rows.length,
      active: n((r) => LIVE_STATUSES.includes(r.status)),
      blocked: n((r) => BLOCKED_STATUSES.includes(r.status)),
    };
  }

  async runUsage(scope: FeedScope, query: FeedUsageQuery): Promise<FeedUsage> {
    const rows = this.scoped(scope);
    const since = windowStartUtc(this.clock.now(), query.days);
    const win = rows.filter((r) => r.createdAt >= since);
    // The calendar month is keyed on when a run FINISHED, matching
    // monthlySpend and therefore the budget cap: a run that started on the last
    // day of a month and finished on the first of the next belongs to the month
    // that was charged for it.
    const month = rows.filter((r) => r.finishedAt && utcMonthKey(r.finishedAt) === query.month);
    const byRepo = new Map<string, { repo: string; runs: number; prs: number; costCents: number }>();
    for (const r of win) {
      const repo = this.repoLabel(r.repoId);
      const cur = byRepo.get(repo) ?? { repo, runs: 0, prs: 0, costCents: 0 };
      cur.runs += 1;
      if (r.prNumber != null) cur.prs += 1;
      cur.costCents += r.costCents;
      byRepo.set(repo, cur);
    }
    return {
      runs: win.length,
      prs: win.filter((r) => r.prNumber != null).length,
      noFix: win.filter((r) => r.status === 'no_fix').length,
      blocked: win.filter((r) => BLOCKED_STATUSES.includes(r.status)).length,
      codex: win.filter((r) => isCodexModel(r.model)).length,
      daily: dailyBuckets(win.map((r) => r.createdAt), query.days, this.clock.now()),
      costCents: win.reduce((a, r) => a + r.costCents, 0),
      monthCostCents: month.reduce((a, r) => a + r.costCents, 0),
      monthInfraSeconds: month.reduce((a, r) => a + runSeconds(r), 0),
      byRepo: [...byRepo.values()].sort((a, b) => b.costCents - a.costCents),
    };
  }

  /** The runs an account owns: the installations linked to it, and nothing else. */
  private scoped(scope: FeedScope): RunRecord[] {
    const ids = new Set(scope.installationIds.map(String));
    if (!ids.size) return [];
    return [...this.runs.values()].filter((r) => ids.has(String(r.installationId)));
  }

  /** The repository label the console shows, name when known and id when not. */
  private repoLabel(repoId: bigint): string {
    return this.repoNames.get(String(repoId)) ?? `repo:${repoId}`;
  }

  /** The title the console shows for a run (its report summary, else the issue). */
  private runTitle(r: RunRecord): string {
    const report = (r.report ?? {}) as { summary?: unknown };
    return typeof report.summary === 'string' ? report.summary : `Issue #${r.issueNumber}`;
  }

  private matches(r: RunRecord, repo: string | undefined, q: string | undefined): boolean {
    const name = this.repoLabel(r.repoId);
    if (repo && name.toLowerCase() !== repo.toLowerCase()) return false;
    return matchesQuery(this.runTitle(r), name, q);
  }

  async counterSnapshot(): Promise<Record<string, number>> {
    return Object.fromEntries(this.counters);
  }

  async listRunEvents(runId: string, limit = 50): Promise<Array<{ ts: Date; kind: string; detail: Record<string, unknown> }>> {
    return (this.events.get(runId) ?? []).slice(-limit).map((e) => ({ ts: e.ts, kind: e.kind, detail: e.detail }));
  }
  async rememberRepoName(repoId: bigint, fullName: string): Promise<void> {
    this.repoNames.set(String(repoId), fullName);
  }
  async repoNameMap(): Promise<Record<string, string>> {
    return Object.fromEntries(this.repoNames);
  }

  /** Test/introspection helper. */
  eventsFor(runId: string): readonly RunEvent[] {
    return this.events.get(runId) ?? [];
  }

  private mustGet(runId: string): RunRecord {
    const r = this.runs.get(runId);
    if (!r) throw new Error(`run ${runId} not found`);
    return r;
  }
}

interface TokenRow {
  runId: string;
  budgetCents: number;
  spentCents: number;
  callCount: number;
  revoked: boolean;
  expiresAt: Date;
}

export class MemoryGatewayTokenStore implements GatewayTokenStore {
  private readonly byHash = new Map<string, TokenRow>();

  constructor(private readonly clock: Clock) {}

  async mint(runId: string, budgetCents: number, expiresAt: Date): Promise<{ token: string }> {
    const token = generateToken();
    this.byHash.set(sha256Hex(token), { runId, budgetCents, spentCents: 0, callCount: 0, revoked: false, expiresAt });
    return { token };
  }

  async lookup(tokenHash: Uint8Array): Promise<TokenRow | null> {
    const row = this.byHash.get(Buffer.from(tokenHash).toString('hex'));
    return row ? { ...row } : null;
  }

  async record(
    tokenHash: Uint8Array,
    costCents: number,
  ): Promise<{ spentCents: number; callCount: number; budgetCents: number } | null> {
    const row = this.byHash.get(Buffer.from(tokenHash).toString('hex'));
    if (!row || row.revoked || row.expiresAt.getTime() < this.clock.now().getTime()) return null;
    row.spentCents += costCents;
    row.callCount += 1;
    return { spentCents: row.spentCents, callCount: row.callCount, budgetCents: row.budgetCents };
  }

  async debit(
    tokenHash: Uint8Array,
    costCents: number,
  ): Promise<{ ok: true; spentCents: number } | { ok: false; reason: 'budget' | 'revoked' | 'missing' | 'expired' }> {
    const hex = Buffer.from(tokenHash).toString('hex');
    const row = this.byHash.get(hex);
    if (!row) return { ok: false, reason: 'missing' };
    if (row.expiresAt.getTime() < this.clock.now().getTime()) return { ok: false, reason: 'expired' };
    const result = applyDebit(row, costCents);
    if (!result.ok) return { ok: false, reason: result.reason };
    row.spentCents = result.spentCents; // atomic in the Postgres adapter (single UPDATE)
    return { ok: true, spentCents: result.spentCents };
  }

  async revoke(runId: string): Promise<void> {
    for (const row of this.byHash.values()) {
      if (row.runId === runId) row.revoked = true;
    }
  }
}

/** A trivial real-time clock; tests inject a fixed one instead. */
export class MemoryAlertStore implements AlertStore {
  private seq = 0;
  private readonly rows: Alert[] = [];
  constructor(private readonly clock: Clock) {}

  async raise(a: { account: string; type: AlertType; message: string; repo?: string; runId?: string }): Promise<Alert> {
    const alert: Alert = {
      id: String(++this.seq),
      account: a.account.toLowerCase(),
      type: a.type,
      message: a.message,
      ...(a.repo ? { repo: a.repo } : {}),
      ...(a.runId ? { runId: a.runId } : {}),
      createdAt: this.clock.now(),
    };
    this.rows.push(alert);
    return alert;
  }
  async list(account: string, limit = 100): Promise<Alert[]> {
    const key = account.toLowerCase();
    return this.rows.filter((r) => r.account === key).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()).slice(0, limit);
  }
  async unreadCount(account: string): Promise<number> {
    const key = account.toLowerCase();
    return this.rows.filter((r) => r.account === key && !r.readAt).length;
  }
  async dismiss(account: string, id: string): Promise<void> {
    const key = account.toLowerCase();
    const r = this.rows.find((x) => x.id === id && x.account === key); // account in the predicate = isolation
    if (r && !r.readAt) r.readAt = this.clock.now();
  }
  async lastEmailedAt(account: string, type: AlertType): Promise<Date | null> {
    const key = account.toLowerCase();
    const sent = this.rows.filter((r) => r.account === key && r.type === type && r.emailSentAt).sort((a, b) => b.emailSentAt!.getTime() - a.emailSentAt!.getTime());
    return sent[0]?.emailSentAt ?? null;
  }
  async markEmailed(id: string): Promise<void> {
    const r = this.rows.find((x) => x.id === id);
    if (r) r.emailSentAt = this.clock.now();
  }
}

export class MemoryActivityStore implements ActivityStore {
  private seq = 0;
  private readonly rows: Activity[] = [];
  constructor(private readonly clock: Clock) {}
  async record(a: Omit<Activity, 'id' | 'createdAt'>): Promise<void> {
    this.rows.push({ ...a, account: a.account.toLowerCase(), id: 'a' + ++this.seq, createdAt: this.clock.now() });
  }
  async list(account: string, limit = 100): Promise<Activity[]> {
    const key = account.toLowerCase();
    return this.rows.filter((r) => r.account === key).sort((x, y) => y.createdAt.getTime() - x.createdAt.getTime()).slice(0, limit);
  }
  async get(account: string, id: string): Promise<Activity | null> {
    const key = account.toLowerCase();
    return this.rows.find((r) => r.id === id && r.account === key) ?? null;
  }
  /**
   * Every row, unscoped. The dev/test mirror of the cross-tenant reads the
   * Postgres admin store does in SQL; nothing on the console path may call it.
   */
  allActivity(): readonly Activity[] {
    return this.rows;
  }
  async monthlySpend(account: string, month: string): Promise<number> {
    const key = account.toLowerCase();
    let total = 0;
    for (const r of this.rows) {
      if (r.account !== key) continue;
      if (utcMonthKey(r.createdAt) === month) total += r.costCents;
    }
    return total;
  }

  /** The activity half of one feed page, same keyset contract as the runs half. */
  async listActivityPage(scope: FeedScope, query: FeedPageQuery): Promise<FeedPage<Activity>> {
    // A run status cannot describe an activity row, so a query carrying one
    // matches nothing here rather than silently ignoring the predicate. Nor can
    // a pull-request outcome: nothing in this ledger opened one.
    if (query.statuses || query.prStates) return { rows: [], nextCursor: null };
    const kinds = activityKindsFor(query.filter ?? 'all');
    if (kinds && kinds.length === 0) return { rows: [], nextCursor: null };
    if (query.before && !ACTIVITY_ID.test(query.before.id)) return { rows: [], nextCursor: null };
    const matched = this.scoped(scope)
      .filter((a) => !kinds || kinds.includes(a.kind))
      .filter((a) => matchesRepoAndQuery(a, query.repo, query.q))
      .filter((a) => isBeforeCursor(a, query.before))
      .sort(compareNewestFirst);
    const page = takePage(matched, query.limit);
    return { rows: page.rows.map((a) => ({ ...a })), nextCursor: page.nextCursor };
  }

  async countActivity(scope: FeedScope, query: FeedCountQuery = {}): Promise<FeedCounts> {
    if (query.statuses || query.prStates) return { ...ZERO_COUNTS }; // neither describes an activity row
    const since = query.sinceDays === undefined ? null : windowStartUtc(this.clock.now(), query.sinceDays);
    const rows = this.scoped(scope)
      .filter((a) => matchesRepoAndQuery(a, query.repo, query.q))
      .filter((a) => !since || a.createdAt >= since);
    const n = (kind: ActivityKind) => rows.filter((a) => a.kind === kind).length;
    return {
      ...ZERO_COUNTS,
      all: rows.length,
      fixes: n('hotfix'),   // a hotfix is activity the console files under Fixes
      reviews: n('review'),
      ci: n('ci_triage'),
      replies: n('reply'),
    };
  }

  async activityUsage(scope: FeedScope, query: FeedUsageQuery): Promise<FeedUsage> {
    const rows = this.scoped(scope);
    const win = rows.filter((a) => a.createdAt >= windowStartUtc(this.clock.now(), query.days));
    const byRepo = new Map<string, { repo: string; runs: number; prs: number; costCents: number }>();
    for (const a of win) {
      const cur = byRepo.get(a.repo) ?? { repo: a.repo, runs: 0, prs: 0, costCents: 0 };
      cur.runs += 1;
      cur.costCents += a.costCents;
      byRepo.set(a.repo, cur);
    }
    return {
      ...ZERO_USAGE,
      runs: win.length,
      codex: win.filter((a) => isCodexModel(a.model)).length,
      daily: dailyBuckets(win.map((a) => a.createdAt), query.days, this.clock.now()),
      costCents: win.reduce((n, a) => n + a.costCents, 0),
      monthCostCents: rows.filter((a) => utcMonthKey(a.createdAt) === query.month).reduce((n, a) => n + a.costCents, 0),
      byRepo: [...byRepo.values()].sort((x, y) => y.costCents - x.costCents),
    };
  }

  /** The activity an account owns: its own login, and nothing else. */
  private scoped(scope: FeedScope): Activity[] {
    const key = scope.account.toLowerCase();
    return this.rows.filter((r) => r.account === key);
  }
}

/**
 * Repository / free-text narrowing for an activity row. Activity stores the
 * repository name directly, so unlike a run it needs no name lookup, but the
 * predicate must stay identical or the same search would return different rows
 * from the two halves of the feed.
 */
function matchesRepoAndQuery(a: Activity, repo: string | undefined, q: string | undefined): boolean {
  if (repo && a.repo.toLowerCase() !== repo.toLowerCase()) return false;
  return matchesQuery(a.note, a.repo, q);
}

export class SystemClock implements Clock {
  now(): Date {
    return new Date();
  }
}
