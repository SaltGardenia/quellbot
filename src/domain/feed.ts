/**
 * The console's run feed, as a domain vocabulary rather than a rendering
 * detail. An account's feed is two ledgers read as one stream: fix runs (the
 * `runs` table) and the lighter actions quellbot also takes (the `activity`
 * table). Both are keyset-paginated newest-first, so a tenant with thousands of
 * rows pays for one page, not for its whole history.
 *
 * Everything here is pure: the filter buckets the chips offer, the cursor
 * encoding the URL carries, and the merge that turns two ordered slices back
 * into one ordered page. Both store adapters and the dashboard read the same
 * definitions, so "Blocked" can never mean one thing in SQL and another in the
 * memory adapter or the UI.
 */
import type { ActivityKind } from './types.ts';

/** The buckets the run chips offer, and the values `?filter=` accepts. */
export type FeedFilter = 'all' | 'active' | 'fixes' | 'reviews' | 'ci' | 'replies' | 'blocked';

/** Chip order, which is also tab order on the Runs page. */
export const FEED_FILTERS: readonly FeedFilter[] = ['all', 'active', 'fixes', 'reviews', 'ci', 'replies', 'blocked'];

/** Human labels for the chips. */
export const FEED_FILTER_LABELS: Readonly<Record<FeedFilter, string>> = {
  all: 'All',
  active: 'Active',
  fixes: 'Fixes',
  reviews: 'Reviews',
  ci: 'CI triage',
  replies: 'Replies',
  blocked: 'Blocked',
};

/** A `?filter=` value from an untrusted URL, or 'all' when it is not a bucket. */
export function asFeedFilter(raw: string | null | undefined): FeedFilter {
  return FEED_FILTERS.includes(raw as FeedFilter) ? (raw as FeedFilter) : 'all';
}

/** Run statuses the console shows as still doing work. */
export const LIVE_STATUSES: readonly string[] = ['queued', 'preparing', 'running', 'policy_check', 'publishing'];

/**
 * Run statuses the console shows as blocked. Wider than `RunStatus`: the
 * gateway's abort reasons (`crashed`, `credential_invalid`, `rate_limited`)
 * reach the row as statuses too, and dropping them here would quietly empty the
 * chip for the accounts that need it most.
 */
export const BLOCKED_STATUSES: readonly string[] = ['policy_blocked', 'budget_exceeded', 'crashed', 'credential_invalid', 'rate_limited'];

/**
 * Which run statuses a bucket admits. `null` means "every status" (no status
 * predicate at all); an empty list means the bucket holds no fix runs, so the
 * run ledger is not queried for it.
 */
export function runStatusesFor(filter: FeedFilter): readonly string[] | null {
  switch (filter) {
    case 'all':
      return null;
    case 'fixes':
      return null; // every run row IS a fix
    case 'active':
      return LIVE_STATUSES;
    case 'blocked':
      return BLOCKED_STATUSES;
    default:
      return []; // reviews / ci / replies live in the activity ledger
  }
}

/**
 * Which activity kinds a bucket admits, with the same `null` / empty meaning.
 * A hotfix is an activity row the console presents as a fix, which is why the
 * "Fixes" chip claims it alongside every run.
 */
export function activityKindsFor(filter: FeedFilter): readonly ActivityKind[] | null {
  switch (filter) {
    case 'all':
      return null;
    case 'fixes':
      return ['hotfix'];
    case 'reviews':
      return ['review'];
    case 'ci':
      return ['ci_triage'];
    case 'replies':
      return ['reply'];
    default:
      return []; // active / blocked are run-only states
  }
}

/**
 * The status predicate for one page of runs: the chip bucket's set, narrowed by
 * an explicit set when the caller wants something the chips do not name (the
 * Overview's "waiting on you" list asks for `pr_opened` alone). `null` still
 * means "no status predicate at all".
 */
export function pageStatuses(filter: FeedFilter, explicit?: readonly string[]): readonly string[] | null {
  const bucket = runStatusesFor(filter);
  if (!explicit) return bucket;
  return bucket ? bucket.filter((s) => explicit.includes(s)) : [...explicit];
}

/** A position in one ledger: keyset pagination orders by (createdAt, id) desc. */
export interface FeedCursor {
  createdAt: Date;
  id: string;
}

/** One page of one ledger. `nextCursor` is non-null exactly when more rows follow. */
export interface FeedPage<T> {
  rows: T[];
  nextCursor: FeedCursor | null;
}

/** A position in the merged feed: where each ledger has been read up to. */
export interface FeedPosition {
  runs?: FeedCursor;
  activity?: FeedCursor;
}

/** Counts per chip bucket. Each store fills the buckets it owns and zeroes the rest. */
export interface FeedCounts {
  all: number;
  active: number;
  fixes: number;
  reviews: number;
  ci: number;
  replies: number;
  blocked: number;
}

export const ZERO_COUNTS: FeedCounts = { all: 0, active: 0, fixes: 0, reviews: 0, ci: 0, replies: 0, blocked: 0 };

/** Bucket-wise sum, so the two ledgers' counts become the feed's counts. */
export function addCounts(a: FeedCounts, b: FeedCounts): FeedCounts {
  return {
    all: a.all + b.all,
    active: a.active + b.active,
    fixes: a.fixes + b.fixes,
    reviews: a.reviews + b.reviews,
    ci: a.ci + b.ci,
    replies: a.replies + b.replies,
    blocked: a.blocked + b.blocked,
  };
}

/** Per-repository totals over the reporting window. */
export interface RepoUsage {
  repo: string;
  runs: number;
  prs: number;
  costCents: number;
}

/**
 * What the console's tiles, sparkline and spend cards need, aggregated by the
 * store. Every field here used to be recomputed by scanning the account's whole
 * run list in the server process; none of it requires a row now.
 *
 * `window` fields cover the trailing N days; `month*` fields the calendar month
 * (the period the budget cap is written against).
 */
export interface FeedUsage {
  /** Rows created in the window. */
  runs: number;
  /** Window rows that produced a pull request. */
  prs: number;
  /** Window runs that finished with no fix. */
  noFix: number;
  /** Window runs in a blocked status. */
  blocked: number;
  /** Window rows run on a non-Claude model (the codex lane's share). */
  codex: number;
  /** One count per UTC day in the window, oldest first. */
  daily: number[];
  /** Window spend, cents. */
  costCents: number;
  /** Calendar-month spend, cents. */
  monthCostCents: number;
  /** Calendar-month machine seconds, from which the Fly infra estimate is derived. */
  monthInfraSeconds: number;
  /** Window totals per repository, largest spend first. */
  byRepo: RepoUsage[];
}

export const ZERO_USAGE: FeedUsage = {
  runs: 0,
  prs: 0,
  noFix: 0,
  blocked: 0,
  codex: 0,
  daily: [],
  costCents: 0,
  monthCostCents: 0,
  monthInfraSeconds: 0,
  byRepo: [],
};

/** Field-wise sum of two ledgers' usage, including a per-repository merge. */
export function addUsage(a: FeedUsage, b: FeedUsage): FeedUsage {
  const days = Math.max(a.daily.length, b.daily.length);
  const daily = new Array<number>(days).fill(0);
  // Align on the newest day: both series end "today", so a shorter one is
  // padded at the front rather than silently shifted a day earlier.
  for (const src of [a.daily, b.daily]) {
    for (let i = 0; i < src.length; i += 1) daily[days - src.length + i]! += src[i]!;
  }
  const byRepo = new Map<string, RepoUsage>();
  for (const r of [...a.byRepo, ...b.byRepo]) {
    const cur = byRepo.get(r.repo);
    if (cur) {
      cur.runs += r.runs;
      cur.prs += r.prs;
      cur.costCents += r.costCents;
    } else byRepo.set(r.repo, { ...r });
  }
  return {
    runs: a.runs + b.runs,
    prs: a.prs + b.prs,
    noFix: a.noFix + b.noFix,
    blocked: a.blocked + b.blocked,
    codex: a.codex + b.codex,
    daily,
    costCents: a.costCents + b.costCents,
    monthCostCents: a.monthCostCents + b.monthCostCents,
    monthInfraSeconds: a.monthInfraSeconds + b.monthInfraSeconds,
    byRepo: [...byRepo.values()].sort((x, y) => y.costCents - x.costCents),
  };
}

/** A row on its way into the merged page, tagged with where it came from. */
export interface FeedItem<T> {
  source: 'runs' | 'activity';
  cursor: FeedCursor;
  row: T;
}

/**
 * Merge two newest-first slices into one page of `limit` rows and work out
 * where each ledger must resume.
 *
 * A ledger the page did not reach keeps the position it came in with, so the
 * next page re-reads it from there: no row is skipped and none is shown twice.
 * `next` is null only when both ledgers are exhausted.
 */
export function mergeFeedPage<T>(
  runs: FeedPage<FeedItem<T>>,
  activity: FeedPage<FeedItem<T>>,
  limit: number,
  before: FeedPosition = {},
): { rows: T[]; next: FeedPosition | null } {
  const pool = [...runs.rows, ...activity.rows].sort(compareItems);
  const taken = pool.slice(0, Math.max(0, limit));
  const more = pool.length > taken.length || runs.nextCursor !== null || activity.nextCursor !== null;
  const next: FeedPosition = {};
  for (const source of ['runs', 'activity'] as const) {
    const last = [...taken].reverse().find((i) => i.source === source)?.cursor ?? before[source];
    if (last) next[source] = last;
  }
  return { rows: taken.map((i) => i.row), next: more ? next : null };
}

/** Newest first, with a total order so equal timestamps still page cleanly. */
function compareItems<T>(a: FeedItem<T>, b: FeedItem<T>): number {
  const t = b.cursor.createdAt.getTime() - a.cursor.createdAt.getTime();
  if (t !== 0) return t;
  if (a.source !== b.source) return a.source === 'runs' ? -1 : 1;
  return a.cursor.id < b.cursor.id ? 1 : a.cursor.id > b.cursor.id ? -1 : 0;
}

/**
 * A merged position as one URL-safe token: the two cursors, in order, with an
 * empty pair for a ledger that has not been read yet. Opaque to the reader but
 * legible in a bug report, which a base64 blob would not be.
 */
export function encodeFeedPosition(p: FeedPosition): string {
  const part = (c: FeedCursor | undefined) => (c ? `${c.createdAt.toISOString()}~${c.id}` : '~');
  return `${part(p.runs)}~${part(p.activity)}`;
}

/**
 * Parse a `?before=` token. Returns null for anything malformed (a hand-edited
 * URL, a stale link, a truncated paste) so the caller falls back to page one
 * rather than answering a 500.
 */
export function decodeFeedPosition(raw: string | null | undefined): FeedPosition | null {
  if (!raw) return null;
  const parts = raw.split('~');
  if (parts.length !== 4) return null;
  const out: FeedPosition = {};
  const at = (iso: string, id: string): FeedCursor | null => {
    if (!iso && !id) return null;
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms) || !id || id.length > 64) return null;
    return { createdAt: new Date(ms), id };
  };
  const runs = at(parts[0]!, parts[1]!);
  const activity = at(parts[2]!, parts[3]!);
  // Either half of a pair being present makes the pair a claim about a
  // position. A half-written one is malformed, not absent: treating it as
  // absent would restart that ledger from its newest row and repeat rows the
  // reader has already seen.
  if (runs === null && (parts[0] || parts[1])) return null;
  if (activity === null && (parts[2] || parts[3])) return null;
  if (runs) out.runs = runs;
  if (activity) out.activity = activity;
  return out.runs || out.activity ? out : null;
}

/** The UTC calendar day an instant falls in, as epoch milliseconds. */
export function utcDayStart(ms: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

/**
 * Start of a trailing window of `days` UTC calendar days ending today. The
 * window and the sparkline share this bound, so the "runs in 30d" number is
 * always the sum of the bars beside it (a rolling 24h*N bound would count a
 * partial extra day the chart never draws).
 */
export function windowStartUtc(now: Date, days: number): Date {
  return new Date(utcDayStart(now.getTime()) - Math.max(0, days - 1) * 864e5);
}

/**
 * Fold per-day counts into `days` trailing UTC buckets, oldest first, with the
 * last bucket being today. Postgres groups by day and hands back one row per
 * day; the memory adapter hands back one entry per row. Both land here.
 */
export function fillDailyBuckets(counts: ReadonlyArray<{ day: Date; n: number }>, days: number, now: Date): number[] {
  const out = new Array<number>(Math.max(0, days)).fill(0);
  const today = utcDayStart(now.getTime());
  for (const { day, n } of counts) {
    const back = Math.round((today - utcDayStart(day.getTime())) / 864e5);
    if (back >= 0 && back < out.length) out[out.length - 1 - back]! += n;
  }
  return out;
}

/** Bucket individual timestamps into the same trailing UTC calendar days. */
export function dailyBuckets(times: readonly Date[], days: number, now: Date): number[] {
  return fillDailyBuckets(
    times.map((day) => ({ day, n: 1 })),
    days,
    now,
  );
}

/** Whether a model id belongs to the codex lane (anything that is not Claude). */
export function isCodexModel(model: string): boolean {
  return !model.startsWith('claude');
}

/** A row the keyset can order: created instant plus a tie-breaking id. */
export interface FeedRow {
  createdAt: Date;
  id: string;
}

/**
 * Keyset predicate: strictly older than `before` under (createdAt desc, id
 * desc). The memory adapter's answer to Postgres's `(created_at, id) < (...)`
 * row comparison, so both adapters page identically.
 */
export function isBeforeCursor(row: FeedRow, before: FeedCursor | undefined): boolean {
  if (!before) return true;
  const t = row.createdAt.getTime();
  const c = before.createdAt.getTime();
  if (t !== c) return t < c;
  return row.id < before.id;
}

/** Newest first, id descending on a tie: the order both adapters return. */
export function compareNewestFirst(a: FeedRow, b: FeedRow): number {
  const t = b.createdAt.getTime() - a.createdAt.getTime();
  if (t !== 0) return t;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

/** Cut a sorted list to `limit` rows and report the cursor to resume from. */
export function takePage<T extends FeedRow>(sorted: readonly T[], limit: number): FeedPage<T> {
  const rows = sorted.slice(0, Math.max(0, limit));
  const last = rows[rows.length - 1];
  const more = sorted.length > rows.length;
  return { rows: [...rows], nextCursor: more && last ? { createdAt: last.createdAt, id: last.id } : null };
}

/** Free-text match: the row's title or its repository name contains `q`. */
export function matchesQuery(title: string, repo: string, q: string | undefined): boolean {
  if (!q) return true;
  const needle = q.toLowerCase();
  return title.toLowerCase().includes(needle) || repo.toLowerCase().includes(needle);
}
