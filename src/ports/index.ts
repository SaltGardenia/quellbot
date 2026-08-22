/**
 * Ports: the interfaces the domain depends on. Every external system (GitHub,
 * Postgres, the sandbox runner, the model upstream, the clock) is reached only
 * through one of these, so the orchestration logic is testable with in-memory
 * fakes and each real integration is a single, swappable adapter (Constitution
 * VI). Signatures track contracts/interfaces.md.
 */
import type {
  CounterName,
  CredentialKind,
  RepoPermission,
  RunStatus,
  SubPhase,
  TokenUsage,
  TriggerSource,
  TriggerVerdict,
} from '../domain/types.ts';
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
  /** Record why the gateway aborted a run; the orchestrator maps it to a
   * terminal state + comment (credential_invalid, rate_limited, budget_exceeded,
   * runaway_stopped). */
  recordAbort(runId: string, reason: string): Promise<void>;
  /** Most-recent runs first (for the ops page). */
  listRuns(limit?: number): Promise<RunRecord[]>;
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

export type ActivityKind = 'review' | 'ci_triage' | 'reply' | 'hotfix';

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

export type { RepoConfig, FileChange };
export type { RepoPermission, CredentialKind, RunStatus, SubPhase, TriggerSource, TriggerVerdict, CounterName, TokenUsage };
