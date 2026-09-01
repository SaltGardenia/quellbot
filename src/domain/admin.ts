/**
 * The operator's view of the whole deployment: types and the pure arithmetic
 * behind them.
 *
 * Everything here is cross-tenant on purpose. The console's own reads are
 * scoped to one account by construction (see FeedScope in ../ports/index.ts),
 * and that boundary is not weakened to serve this page; the admin surface gets
 * its own store, its own queries and its own types, so the isolated path stays
 * isolated and the crossing is one auditable module.
 */
import { BLOCKED_STATUSES } from './feed.ts';


/** How Pro is priced, in cents. The only place a price appears in the code. */
export const PLAN_PRICE_CENTS = {
  /** Pro, billed monthly. */
  pro: 2900,
  /** Pro, billed yearly: ten months for twelve. */
  'pro-yearly': 29000,
} as const;

export type PricedPlan = keyof typeof PLAN_PRICE_CENTS;

/**
 * Monthly recurring revenue, in cents, from a count of live subscriptions per
 * plan.
 *
 * DERIVED, not billed. Nothing in the schema stores an amount: there is no
 * price, invoice, charge or refund column anywhere, so this multiplies a plan
 * count by the list price above. It is therefore blind to discounts, refunds,
 * proration, tax and currency conversion, and it is only as right as our
 * subscription rows are. That is what the reconciliation panel is for; label
 * this figure as derived wherever it is shown.
 */
export function mrrCents(counts: Readonly<Record<string, number>>): number {
  const monthly = (counts['pro'] ?? 0) * PLAN_PRICE_CENTS.pro;
  // A yearly subscription contributes a twelfth of its price to each month.
  const yearly = Math.round(((counts['pro-yearly'] ?? 0) * PLAN_PRICE_CENTS['pro-yearly']) / 12);
  return monthly + yearly;
}

/**
 * The reasons a run can end badly that we chose deliberately.
 *
 * `runs.error_code` normally holds one of the codes below, but the catch-all in
 * orchestrator/run.ts also writes `err.message.slice(0, 200)` into it, so the
 * column's real cardinality is unbounded. Any "why runs fail" list has to fold
 * that tail into one bucket or it degenerates into a list of unique strings.
 *
 * The terminal statuses are here too, because a run can fail without recording
 * a code at all (a policy block records none), and the caller falls back to the
 * status in that case. Without them every policy block would read as 'other',
 * which is the least useful thing the chart could say about the commonest
 * failure it has.
 */
export const KNOWN_ERROR_CODES = [
  'issue_gone',
  'credential_invalid',
  'rate_limited',
  'budget_exceeded',
  'runaway_stopped',
  'no_bundle',
  'interrupted',
  ...BLOCKED_STATUSES,
] as const;

const KNOWN_ERROR_SET: ReadonlySet<string> = new Set<string>(KNOWN_ERROR_CODES);

/** A stable bucket for a failure reason, folding raw exception text into 'other'. */
export function bucketErrorCode(raw: string | null | undefined): string | null {
  if (!raw) return null;
  return KNOWN_ERROR_SET.has(raw) ? raw : 'other';
}

/** The chips on the admin runs list. */
export const ADMIN_RUN_FILTERS = ['all', 'active', 'failed', 'prs'] as const;
export type AdminRunFilter = (typeof ADMIN_RUN_FILTERS)[number];

export function asAdminRunFilter(v: string | null | undefined): AdminRunFilter {
  return (ADMIN_RUN_FILTERS as readonly string[]).includes(v ?? '') ? (v as AdminRunFilter) : 'all';
}

export const ADMIN_RUN_FILTER_LABELS: Record<AdminRunFilter, string> = {
  all: 'All',
  active: 'In flight',
  failed: 'Failed',
  prs: 'Opened a PR',
};

/**
 * How many rows the Pulse page's two lists carry.
 *
 * Both are bounded scrollers, so this is what is worth scrolling rather than
 * what fits on screen: the operator wants to see the shape of the last few
 * weeks of signups without leaving the page.
 */
export const PULSE_LIST_ROWS = 20;

/** A day bucket in a series. `day` is a UTC 'YYYY-MM-DD' key. */
export interface DayBucket {
  day: string;
  n: number;
}

/**
 * Everything the Pulse page reads out of the ledgers in one shape, so the page
 * costs one round of queries rather than one per tile.
 *
 * Windows are trailing days ending now, not calendar periods: `window` and
 * `prevWindow` are the same length back to back, which is what makes their
 * difference an honest delta.
 */
export interface AdminPulse {
  signups: {
    total: number;
    deleted: number;
    window: number;
    prevWindow: number;
    daily: readonly DayBucket[];
  };
  runs: {
    window: number;
    prevWindow: number;
    failedWindow: number;
    /** Failures in the window before this one, so the rate has a comparison. */
    failedPrevWindow: number;
    prsWindow: number;
    costCentsWindow: number;
    daily: readonly DayBucket[];
    failedDaily: readonly DayBucket[];
  };
  activity: {
    window: number;
    /** The window before this one, so a Work delta can cover both ledgers. */
    prevWindow: number;
    costCentsWindow: number;
  };
  /** Distinct accounts that produced a run or an activity row in the window. */
  activeAccounts: number;
  /** Newest accounts first, at most PULSE_LIST_ROWS of them. */
  recentSignups: ReadonlyArray<{ login: string; createdAt: Date; invitedBy: string }>;
  /** Newest failures first, across every tenant, at most PULSE_LIST_ROWS. */
  recentFailures: ReadonlyArray<AdminRunRow>;
  /**
   * Why runs ended badly over the window, biggest first.
   *
   * Keyed on the error code when there is one and the terminal status when
   * there is not, because a policy block records no code: bucketing on the code
   * alone left this empty while the failure tile beside it counted five, and a
   * dashboard whose own two numbers disagree is worse than no dashboard.
   * Totals to failedWindow.
   */
  errorBuckets: ReadonlyArray<{ code: string; n: number }>;
}

/**
 * One row of the system-wide run list.
 *
 * `repo` is resolved in SQL from repo_names, and `installationId` is carried so
 * the caller can put an account against it; the run ledger itself knows only
 * the installation that produced the run.
 */
export interface AdminRunRow {
  id: string;
  installationId: bigint;
  repo: string;
  issueNumber: number;
  status: string;
  subPhase: string | null;
  model: string;
  costCents: number;
  prNumber: number | null;
  prState: string | null;
  errorCode: string | null;
  createdAt: Date;
  finishedAt: Date | null;
}

/** The narrowing the system-wide run list applies. */
export interface AdminRunsQuery {
  limit: number;
  filter: AdminRunFilter;
  /** Resume strictly after this position; absent means the newest page. */
  before?: { createdAt: Date; id: string };
  /** 'claude' or 'codex', matched on the model id's prefix. */
  lane?: 'claude' | 'codex';
  /** Exact "owner/repo", case-insensitive. */
  repo?: string;
  /** Restrict to these installations (an account drill-down). */
  installationIds?: readonly bigint[];
}

export interface AdminRunsPage {
  rows: readonly AdminRunRow[];
  counts: Record<AdminRunFilter, number>;
  next: { createdAt: Date; id: string } | null;
}

/**
 * What one account has done, all time, summed from both ledgers.
 *
 * Keyed by lowercased login. Fix runs are keyed by installation and activity by
 * login, so the run half is resolved through installations_map before the two
 * are added; an account with no installation contributes only its activity.
 */
export interface AccountLedger {
  runs: number;
  prs: number;
  failed: number;
  costCents: number;
  /** The newest row in either ledger; null for an account that has done nothing. */
  lastActiveAt: Date | null;
}

export const ZERO_LEDGER: AccountLedger = { runs: 0, prs: 0, failed: 0, costCents: 0, lastActiveAt: null };

/** The chips on the admin accounts list. */
export const ACCOUNT_FILTERS = ['all', 'pro', 'free', 'attention', 'deleted'] as const;
export type AccountFilter = (typeof ACCOUNT_FILTERS)[number];

export function asAccountFilter(v: string | null | undefined): AccountFilter {
  return (ACCOUNT_FILTERS as readonly string[]).includes(v ?? '') ? (v as AccountFilter) : 'all';
}

export const ACCOUNT_FILTER_LABELS: Record<AccountFilter, string> = {
  all: 'All',
  pro: 'Pro',
  free: 'Free',
  attention: 'Needs attention',
  deleted: 'Deleted',
};

/** How the accounts list is ordered. */
export const ACCOUNT_SORTS = ['recent', 'newest', 'spend', 'runs'] as const;
export type AccountSort = (typeof ACCOUNT_SORTS)[number];

export function asAccountSort(v: string | null | undefined): AccountSort {
  return (ACCOUNT_SORTS as readonly string[]).includes(v ?? '') ? (v as AccountSort) : 'recent';
}

export const ACCOUNT_SORT_LABELS: Record<AccountSort, string> = {
  recent: 'Last active',
  newest: 'Newest',
  spend: 'Spend',
  runs: 'Runs',
};

/** Whether a run's model id belongs to the codex lane. Prefix, as in SQL. */
export function laneOf(model: string): 'claude' | 'codex' {
  return model.startsWith('claude') ? 'claude' : 'codex';
}

/**
 * Encode a run-list position. One ledger, so unlike the console's merged feed
 * this is a single (timestamp, id) pair rather than a pair of them.
 */
export function encodeRunCursor(c: { createdAt: Date; id: string }): string {
  return `${c.createdAt.toISOString()}~${c.id}`;
}

/** Parse a `?before=` token, returning null for anything malformed. */
export function decodeRunCursor(raw: string | null | undefined): { createdAt: Date; id: string } | null {
  if (!raw) return null;
  const i = raw.indexOf('~');
  if (i <= 0) return null;
  const ms = Date.parse(raw.slice(0, i));
  const id = raw.slice(i + 1);
  if (!Number.isFinite(ms) || !id || id.length > 64) return null;
  return { createdAt: new Date(ms), id };
}

/** UTC 'YYYY-MM-DD' keys for the last `days` days, oldest first, ending today. */
export function dayKeys(days: number, now: Date): string[] {
  const out: string[] = [];
  const end = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  for (let i = days - 1; i >= 0; i--) out.push(new Date(end - i * 86_400_000).toISOString().slice(0, 10));
  return out;
}

/**
 * Pad a sparse day series out to one bucket per day, zero-filled.
 *
 * Grouped SQL returns only the days that had rows, so a chart drawn straight
 * from it silently compresses quiet days out of existence and misreads the
 * shape of the trend.
 */
export function fillDays(rows: ReadonlyArray<DayBucket>, days: number, now: Date): DayBucket[] {
  const seen = new Map(rows.map((r) => [r.day, r.n]));
  return dayKeys(days, now).map((day) => ({ day, n: seen.get(day) ?? 0 }));
}
