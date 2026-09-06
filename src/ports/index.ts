/**
 * Ports: the interfaces the domain depends on. Every external system (GitHub,
 * Postgres, the sandbox runner, the model upstream, the clock) is reached only
 * through one of these, so the orchestration logic is testable with in-memory
 * fakes and each real integration is a single, swappable adapter (Constitution
 * VI). Signatures track contracts/interfaces.md.
 */
import type {
  ActivityKind,
  CounterName,
  CredentialKind,
  PrState,
  RepoPermission,
  RunStatus,
  SubPhase,
  TokenUsage,
  TriggerSource,
  TriggerVerdict,
} from '../domain/types.ts';
import type { FeedCounts, FeedFilter, FeedCursor, FeedPage, FeedUsage } from '../domain/feed.ts';
import type { AccountLedger, AdminPulse, AdminRunRow, AdminRunsPage, AdminRunsQuery } from '../domain/admin.ts';
import type { RepoConfig } from '../config/schema.ts';
import type { FileChange } from '../domain/policy.ts';

/** Deterministic time source (so tests need no wall clock). */
export interface Clock {
  now(): Date;
}

export interface NewTriggerEvent {
  deliveryGuid: string;
  repoId: bigint;
  issueNumber: number;
  source: TriggerSource;
  actorId: bigint;
  actorLogin: string;
  actorPermission?: RepoPermission;
  guidance?: string | null;
  verdict: TriggerVerdict;
  refusalDetail?: string | null;
  runId?: string | null;
}

export interface RunRecord {
  id: string;
  installationId: bigint;
  repoId: bigint;
  issueNumber: number;
  triggerEventId: string;
  status: RunStatus;
  subPhase: SubPhase | null;
  baseBranch: string;
  baseSha: string | null;
  branchName: string | null;
  headSha: string | null;
  prNumber: number | null;
  /** What that pull request became. 'open' until something says otherwise, so a
   *  run whose PR nobody has told us about stays visible rather than vanishing. */
  prState: PrState;
  /** When prState was last established (webhook or re-check); null = never. */
  prStateAt: Date | null;
  progressCommentId: number | null;
  model: string;
  budgetCents: number;
  costCents: number;
  timeoutS: number;
  policyVerdict: unknown | null;
  report: unknown | null;
  errorCode: string | null;
  /** Reason a run was aborted by the gateway (budget/runaway/credential/rate). */
  abortReason: string | null;
  supersededBy: string | null;
  createdAt: Date;
  finishedAt: Date | null;
}

export interface NewRun {
  installationId: bigint;
  repoId: bigint;
  issueNumber: number;
  triggerEventId: string;
  baseBranch: string;
  model: string;
  budgetCents: number;
  timeoutS: number;
}

export type InsertRunResult =
  | { kind: 'created'; run: RunRecord }
  | { kind: 'coalesced'; activeRunId: string };

/**
 * The account whose rows a console query may read, resolved to the key each
 * ledger is written against: fix runs carry the installation that produced
 * them, activity carries the account login. Building a scope is the ONE place
 * ownership is decided, and every paged/aggregate read below takes one, so
 * tenant isolation is a parameter of the query rather than a filter applied
 * afterwards (Invariant: an account only ever sees its own rows).
 */
export interface FeedScope {
  /** Lowercased account login. */
  account: string;
  /** Every installation this account owns. Empty means the account owns none,
   *  which must read as "no runs", never as "no predicate". */
  installationIds: readonly bigint[];
}

/** One page of an account's feed, newest first, by keyset (never OFFSET). */
export interface FeedPageQuery {
  /** Maximum rows to return. */
  limit: number;
  /** Resume strictly after this position; absent means the newest page. */
  before?: FeedCursor;
  /** Chip bucket; absent means 'all'. */
  filter?: FeedFilter;
  /**
   * An explicit run-status set, intersected with the bucket's. For the one
   * console list the chips do not name (pull requests waiting on a human).
   * A status is a property of a fix run, so the activity ledger answers a query
   * carrying one with no rows rather than pretending to match.
   */
  statuses?: readonly string[];
  /**
   * Which pull-request outcomes to keep, intersected with the above. The
   * Overview's waiting list asks for 'open' only, so a merged or closed pull
   * request leaves the card the moment we learn about it. Like `statuses` this
   * describes a fix run, so the activity ledger answers with no rows.
   */
  prStates?: readonly PrState[];
  /** Exact "owner/repo", case-insensitive. */
  repo?: string;
  /** Free text matched against the row's title and its repository name. */
  q?: string;
}

/** The narrowing a count or aggregate applies, minus the bucket itself. */
export interface FeedCountQuery {
  repo?: string;
  q?: string;
  /** Only rows created in the last N days; absent means the whole history. */
  sinceDays?: number;
  /**
   * An explicit run-status set, for a total the chips do not name (how many
   * pull requests are waiting on a human, of which the Overview lists five).
   * As on FeedPageQuery, the activity ledger counts none of these.
   */
  statuses?: readonly string[];
  /** The same pull-request narrowing the page applies, so the tile above the
   *  list and the list itself can never disagree about what is waiting. */
  prStates?: readonly PrState[];
}

/** The reporting periods the console's tiles and spend cards are written against. */
export interface FeedUsageQuery {
  /** Calendar month 'YYYY-MM' (UTC) for the month-to-date figures. */
  month: string;
  /** Trailing days for the window figures and the sparkline. */
  days: number;
}

/** Persistence for trigger events and runs (Postgres in prod, memory in tests). */
export interface RunStore {
  /**
   * Claim a webhook delivery GUID for processing. Returns true if newly
   * claimed, false on a replay (caller stops with no side effects). Backed by
   * the trigger_events delivery_guid UNIQUE constraint (Invariant 7).
   */
  claimDelivery(deliveryGuid: string): Promise<boolean>;
  /** Record the outcome of evaluating a trigger (audit + abuse metrics). */
  recordTriggerEvent(ev: NewTriggerEvent): Promise<{ id: string }>;
  /** Single insert guarded by the active-run partial unique index. */
  insertRunIfNoActive(run: NewRun): Promise<InsertRunResult>;
  getRun(runId: string): Promise<RunRecord | null>;
  /** Persist the id of the run's single progress comment (no state change). */
  setProgressComment(runId: string, commentId: number): Promise<void>;
  /** Add to the run's metered cost (authoritative post-run total). */
  addCost(runId: string, costCents: number): Promise<void>;
  /** Record the base SHA pinned at clone time. */
  setBaseSha(runId: string, baseSha: string): Promise<void>;
  /** Transition guarded by the state machine; appends a run_event atomically. */
  transitionRun(
    runId: string,
    to: RunStatus,
    patch?: Partial<RunRecord>,
    detail?: Record<string, unknown>,
  ): Promise<RunRecord>;
  /** Total spend for an installation in a calendar month 'YYYY-MM' (UTC). */
  monthlySpend(installationId: bigint, month: string): Promise<number>;
  appendEvent(runId: string, kind: string, detail: Record<string, unknown>): Promise<void>;
  bumpCounter(name: CounterName, day?: string): Promise<void>;
  /**
   * Record what a pull request became, for every run of THIS installation that
   * opened it. The installation id is part of the predicate rather than a check
   * on the result, so a delivery about one tenant's repository can never rewrite
   * another tenant's row even if the repo id or PR number collide. Returns how
   * many rows it touched (0 = we have no run for that pull request).
   */
  setPrState(o: { installationId: bigint; repoId: bigint; prNumber: number; state: PrState; at: Date }): Promise<number>;
  /** Record why the gateway aborted a run; the orchestrator maps it to a
   * terminal state + comment (credential_invalid, rate_limited, budget_exceeded,
   * runaway_stopped). */
  recordAbort(runId: string, reason: string): Promise<void>;
  /** Most-recent runs first, SYSTEM-WIDE (the ops page and boot reconciliation
   *  only). Every per-account read goes through listRunsPage instead. */
  listRuns(limit?: number): Promise<RunRecord[]>;
  /**
   * One account-scoped page of runs, newest first, by keyset on
   * (created_at, id). No OFFSET, so page 400 costs what page 1 costs.
   */
  listRunsPage(scope: FeedScope, query: FeedPageQuery): Promise<FeedPage<RunRecord>>;
  /** Run counts per chip bucket for an account (the numbers on the chips). */
  countRuns(scope: FeedScope, query?: FeedCountQuery): Promise<FeedCounts>;
  /** Window + month aggregates for an account: spend, infra seconds, daily
   *  buckets and per-repository totals, computed without returning a row. */
  runUsage(scope: FeedScope, query: FeedUsageQuery): Promise<FeedUsage>;
  /** Snapshot of the operational counters. */
  counterSnapshot(): Promise<Record<string, number>>;
  /** A run's events, oldest first (for the run-detail timeline). */
  listRunEvents(runId: string, limit?: number): Promise<Array<{ ts: Date; kind: string; detail: Record<string, unknown> }>>;
  /** Durable repo id -> "owner/repo" name (so links survive restarts). */
  rememberRepoName(repoId: bigint, fullName: string): Promise<void>;
  /** All known repo id -> "owner/repo" mappings. */
  repoNameMap(): Promise<Record<string, string>>;
}

export interface GatewayTokenState {
  runId: string;
  budgetCents: number;
  spentCents: number;
  callCount: number;
  revoked: boolean;
  expiresAt: Date;
}

/** Per-run gateway token store. Accumulates spend + call count; the gateway's
 * enforcement policy decides when to stop (see gateway/policy.ts). */
export interface GatewayTokenStore {
  mint(runId: string, budgetCents: number, expiresAt: Date): Promise<{ token: string }>;
  /** Resolve a token hash to its run + usage state (null if unknown). */
  lookup(tokenHash: Uint8Array): Promise<GatewayTokenState | null>;
  /** Atomically add a call's cost and increment the call count; returns the
   * new state (null if the token is unknown/revoked/expired). */
  record(
    tokenHash: Uint8Array,
    costCents: number,
  ): Promise<{ spentCents: number; callCount: number; budgetCents: number } | null>;
  /** Legacy atomic cents debit (metered reference semantics; used by tests). */
  debit(
    tokenHash: Uint8Array,
    costCents: number,
  ): Promise<{ ok: true; spentCents: number } | { ok: false; reason: 'budget' | 'revoked' | 'missing' | 'expired' }>;
  revoke(runId: string): Promise<void>;
}

export type AlertType = 'credential_invalid' | 'budget_cap_reached' | 'rate_limited' | 'run_failed';

export interface Alert {
  id: string;
  account: string; // owning account login (lowercased) - the isolation key
  type: AlertType;
  message: string;
  repo?: string;
  runId?: string;
  createdAt: Date;
  readAt?: Date;
  emailSentAt?: Date;
}

/** A non-fix action quellbot took (PR review, CI triage, mention reply). Fixes
 * are RunRecords; these are the lighter-weight actions that also cost money and
 * count as activity in the dashboard. */
export interface Activity {
  id: string;
  account: string; // owning account login (lowercased) - the isolation key
  repo: string;
  kind: ActivityKind;
  ref: string;         // PR number, commit sha, or comment ref (for display)
  prNumber?: number;   // present when it relates to a PR (for linking)
  costCents: number;
  model: string;
  note: string;        // short human summary for the activity feed
  url?: string;        // GitHub link (PR/commit) for the row
  createdAt: Date;
}

export interface ActivityStore {
  record(a: Omit<Activity, 'id' | 'createdAt'>): Promise<void>;
  list(account: string, limit?: number): Promise<Activity[]>; // newest first, account-scoped
  /** One row by id, scoped to its owning account so the console's detail page
   *  can resolve a review, CI triage or reply the same way it resolves a run.
   *  Null when it does not exist OR belongs to another account: the caller must
   *  not be able to tell those apart. */
  get(account: string, id: string): Promise<Activity | null>;
  /** The activity half of one feed page, with the same keyset contract as
   *  RunStore.listRunsPage so the two merge into a single stream. */
  listActivityPage(scope: FeedScope, query: FeedPageQuery): Promise<FeedPage<Activity>>;
  /** Activity counts per chip bucket (review / CI triage / reply / hotfix). */
  countActivity(scope: FeedScope, query?: FeedCountQuery): Promise<FeedCounts>;
  /** The activity half of the console's aggregates. */
  activityUsage(scope: FeedScope, query: FeedUsageQuery): Promise<FeedUsage>;
  /** Total review/CI/reply spend (cents) for an account in a calendar month
   * 'YYYY-MM' (UTC). Un-truncated aggregate: the budget gate must see every
   * row this month, not just a recent window. */
  monthlySpend(account: string, month: string): Promise<number>;
}

/** Per-tenant health alerts (dead token, budget cap, rate limit, run failure).
 * Every method is account-scoped; there is no cross-account read path. */
export interface AlertStore {
  raise(a: { account: string; type: AlertType; message: string; repo?: string; runId?: string }): Promise<Alert>;
  list(account: string, limit?: number): Promise<Alert[]>; // newest first
  unreadCount(account: string): Promise<number>;
  dismiss(account: string, id: string): Promise<void>; // no-op unless the alert belongs to account
  lastEmailedAt(account: string, type: AlertType): Promise<Date | null>;
  markEmailed(id: string): Promise<void>;
}

export interface IssueContext {
  number: number;
  title: string;
  body: string | null;
  authorLogin: string;
  state: 'open' | 'closed';
  isPullRequest: boolean;
}

export interface ProgressView {
  status: RunStatus;
  subPhase?: SubPhase | null;
  costCents?: number;
  prUrl?: string;
  failure?: { reason: string; detail: string };
}

/** Everything quellbot does against GitHub. */
export interface GitHubClient {
  resolveActorPermission(repoId: bigint, userLogin: string): Promise<RepoPermission>;
  getIssue(repoId: bigint, issueNumber: number): Promise<IssueContext | null>;
  /** Fetch and validate `.github/quellbot.yml`; null means file absent. */
  fetchConfig(repoId: bigint, ref: string): Promise<unknown | null>;
  react(repoId: bigint, target: { issueNumber: number } | { commentId: number }): Promise<void>;
  /** Create on first call, edit thereafter; returns the owned comment id. */
  upsertProgressComment(
    repoId: bigint,
    issueNumber: number,
    commentId: number | null,
    view: ProgressView,
  ): Promise<number>;
  openPullRequest(input: {
    repoId: bigint;
    baseBranch: string;
    headBranch: string;
    title: string;
    body: string;
  }): Promise<{ number: number; url: string }>;
  /** Push the run's branch from a prepared workspace/bundle. */
  pushBranch(input: { repoId: bigint; branch: string; bundlePath: string; baseSha: string }): Promise<{ headSha: string }>;
  getDefaultBranch(repoId: bigint): Promise<string>;
  /** Head SHA of a branch (null if absent). Used to pin the run's base SHA so
   * the remote compare/diff works. Optional (fakes may omit it). */
  getBranchSha?(repoId: bigint, branch: string): Promise<string | null>;
  /** Delete a branch (best-effort cleanup when a policy gate blocks a run
   * whose runner already pushed, e.g. the Fly sandbox). Optional. */
  deleteBranch?(repoId: bigint, branch: string): Promise<void>;
}

/** Whether the deployment has a usable model credential (D7/D8). */
export interface CredentialProvider {
  isConfigured(): boolean;
  kind(): CredentialKind;
  /** Cost model: 'metered' for API keys (dollars), 'subscription' for OAuth. */
  costModel(): 'metered' | 'subscription';
  /**
   * The raw credential, used ONLY by the model gateway to inject upstream.
   * Never enters the sandbox. Null when unconfigured.
   */
  secret(): string | null;
  /** Mark the credential dead (upstream 401/403) so further runs refuse fast. */
  markInvalid(): void;
}

/** The task handed to the sandbox. */
export interface RunTask {
  runId: string;
  repoFullName: string;
  baseBranch: string;
  baseSha: string;
  issue: { number: number; title: string; body: string | null };
  guidance: string | null;
  config: RepoConfig;
  model: string;
}

/** The sandbox's result: file changes + a structured report (validated). */
export interface RunResult {
  outcome: 'fixed' | 'no_fix' | 'crashed';
  report: unknown;
  changes: readonly FileChange[];
  bundlePath: string | null;
  usage: TokenUsage;
}

/** The pluggable execution backend (local-docker / fly-machines). */
export interface RunnerBackend {
  execute(task: RunTask, opts: { deadline: Date; gatewayToken: string }): Promise<RunResult>;
  cancel(runId: string): Promise<void>;
}

/**
 * Deliberately UNSCOPED reads, for the operator's admin console only.
 *
 * Every other read on this page takes a FeedScope, because tenant isolation
 * here is a predicate rather than a filter applied afterwards. This interface
 * is the one exception and it is a separate interface on purpose: adding an
 * "all tenants" branch to the scoped queries would put a bypass inside the
 * isolation code path, where a future edit could reach it by accident.
 *
 * Nothing behind this interface may be reached without an isAdminLogin check at
 * the route, and it is read-only by construction: there are no writes on it.
 */
export interface AdminStore {
  /** Every number the Pulse page shows, over a trailing window of `days`. */
  pulse(days: number): Promise<AdminPulse>;
  /** One page of the system-wide run list, newest first, by keyset. */
  runsPage(query: AdminRunsQuery): Promise<AdminRunsPage>;
  /**
   * All-time totals per account, keyed by lowercased login.
   *
   * One query rather than one per account: the accounts list needs a figure
   * beside every row, and asking per row is how a list of fifty becomes a
   * hundred round trips.
   */
  accountLedgers(): Promise<Map<string, AccountLedger>>;
}

export type { RepoConfig, FileChange };
export type { RepoPermission, CredentialKind, RunStatus, SubPhase, TriggerSource, TriggerVerdict, CounterName, TokenUsage, ActivityKind };
export type { FeedCounts, FeedCursor, FeedFilter, FeedPage, FeedUsage };
export type { AccountLedger, AdminPulse, AdminRunRow, AdminRunsPage, AdminRunsQuery };
