/**
 * Ports: the interfaces the domain depends on. Every external system (GitHub,
 * Postgres, the sandbox runner, the model upstream, the clock) is reached only
 * through one of these, so the orchestration logic is testable with in-memory
 * fakes and each real integration is a single, swappable adapter.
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
import type { RepoConfig } from '../config/schema.ts';
import type { FileChange } from '../domain/policy.ts';
import type { DockerRunnerSettings } from '../config/server-env.ts';
import type { LaneId } from '../lanes/index.ts';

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
  supersededBy: string | null;
  /** The prompt that drove the run, as `promptStamp` writes it (`build@3`); null on a run from before it was recorded. */
  prompt: string | null;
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
  /** The prompt the run will be driven by, such as `build@3`. */
  prompt?: string;
}

export type InsertRunResult = { kind: 'created'; run: RunRecord } | { kind: 'coalesced'; activeRunId: string };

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
  transitionRun(runId: string, to: RunStatus, patch?: Partial<RunRecord>, detail?: Record<string, unknown>): Promise<RunRecord>;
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
  /** Most-recent runs first, SYSTEM-WIDE (boot reconciliation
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
  ref: string; // PR number, commit sha, or comment ref (for display)
  prNumber?: number; // present when it relates to a PR (for linking)
  costCents: number;
  model: string;
  note: string; // short human summary for the activity feed
  url?: string; // GitHub link (PR/commit) for the row
  /** The prompts that produced it, such as `review@3` or `review@3, review-synth@1`. Absent on older rows. */
  prompt?: string;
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

// --- Installation accounts and their settings ------------------------------

/** A stored model credential, encrypted with SECRET_KEY. */
export interface StoredCredential {
  kind: CredentialKind;
  ciphertext: string;
  /** For display, e.g. "…AAAA". */
  lastFour: string;
  updatedAt: Date;
}

/**
 * The codex-lane credential. The ChatGPT subscription chain rotates its
 * refresh token on every use: `refreshedAt` records the last rotation, and
 * `rejectedAt` latches a permanent rejection so a spent chain is not retried.
 */
export interface CodexCredential {
  kind: string;
  ciphertext: string;
  lastFour: string;
  /** When it was connected, or last refreshed. */
  updatedAt: Date;
  refreshedAt?: Date;
  rejectedAt?: Date;
}

/** A connected Fly.io account: the API token (encrypted) and where runner machines start. */
export interface FlyConfig {
  apiTokenCiphertext: string;
  app: string;
  image: string;
  lastFour: string;
}

/** Per-repository trigger overrides. Blank fields inherit the account default. */
export interface TriggerOverride {
  /** Title and body openings that start work on this repository. */
  slugs?: string[];
}

/**
 * An account's issue defaults. A configured slug on a NEW issue is the only
 * thing that starts work on its own; `/build` is the human's half of the
 * loop, not a trigger, so it is not configurable.
 */
export interface AccountTriggers {
  /** Master switch for slug triggers. */
  slugOn: boolean;
  /** The slugs that start work. */
  slugs: string[];
  /** Implement the plan straight away. When false, the plan waits for a `/build` reply. */
  autoBuild: boolean;
  /** Apply triage labels when an issue opens. */
  labelingOn: boolean;
}

export interface RepoSettings {
  modelTier?: 'sonnet' | 'opus';
  /** Optional repository credential (wins over the account's). */
  credential?: StoredCredential;
  /** Optional repository Fly runner (wins over the account's). */
  fly?: FlyConfig;
  /** Extra environment for this repository's runs. */
  env?: Record<string, string>;
  /** Trigger overrides (blank fields inherit the account defaults). */
  trigger?: TriggerOverride;
  /** Claude model id for this repository. */
  model?: string;
  /** Codex model id for this repository. Separate from `model` because a
   * model only means anything on its own lane: mixing them hands a Claude id
   * to `codex -m`, which rejects it. */
  codexModel?: string;
  /** Which model lane this repository uses (overrides the account default). */
  lane?: 'claude' | 'codex';
  /** Reasoning effort for the codex lane (low|medium|high); ignored for claude. */
  effort?: string;
  /** The installation account the repository belongs to (its owner). */
  accountLogin?: string;
  /** Master on/off for this repository. Undefined or true means enabled. */
  enabled?: boolean;
  /** Auto-build override. Undefined inherits the account default. */
  autoBuild?: boolean;
}

/** An installation account: the user or organisation the App is installed on. */
export interface Account {
  login: string;
  createdAt: Date;
  /** Where alert mail goes. */
  email?: string;
  /** Default model id for the claude lane. */
  defaultModel?: string;
  /** Which model lane the account uses by default. */
  defaultLane?: 'claude' | 'codex';
  /** Default model id for the codex lane (empty means codex's own default). */
  codexModel?: string;
  /** Default reasoning effort for the codex lane (low|medium|high). */
  codexEffort?: string;
  /** Review new pull requests (default on). */
  prReviewOn?: boolean;
  /** Skip a review and ask to split when additions exceed this (default 7000). */
  prReviewMaxAdds?: number;
  /** Triage failed CI runs (default on). */
  ciTriageOn?: boolean;
  /** Monthly cap; undefined means the deployment default. */
  monthlyCapCents?: number;
  maxModelCallsPerRun?: number;
}

/** Everything a tenant repository holds, as read at boot. Logins and repository names are lowercase. */
export interface TenantRows {
  accounts: Account[];
  installations: Array<{ installationId: number; accountLogin: string }>;
  credentials: Array<{ login: string; credential: StoredCredential }>;
  codexCredentials: Array<{ login: string; credential: CodexCredential }>;
  fly: Array<{ login: string; fly: FlyConfig }>;
  triggers: Array<{ login: string; triggers: AccountTriggers }>;
  repos: Array<{ repo: string; settings: RepoSettings }>;
}

/**
 * Where installation accounts and their settings are kept. Every write
 * resolves once the change is stored and rejects when it is not, so a caller
 * never reports a change that was lost. Logins and repository names arrive
 * lowercased. `adapters/postgres/tenant.ts` and `adapters/memory/tenant.ts`
 * are the implementations.
 */
export interface TenantRepository {
  load(): Promise<TenantRows>;
  /** Insert or replace an account's settings row (its creation time is kept). */
  saveAccount(account: Account): Promise<void>;
  linkInstallation(installationId: number, accountLogin: string): Promise<void>;
  /** Store, or with null remove, an account's claude-lane credential. */
  saveCredential(login: string, credential: StoredCredential | null): Promise<void>;
  /** Store, or with null remove, an account's codex-lane credential. */
  saveCodexCredential(login: string, credential: CodexCredential | null): Promise<void>;
  /**
   * Replace the codex credential only while the stored one still passes
   * `isCurrent`, as one atomic step, so two writers holding the same rotating
   * chain can never both win. `next` builds the replacement from the stored
   * row. Resolves to whether it swapped and what is stored now: the new row,
   * or the newer one that won.
   */
  swapCodexCredential(
    login: string,
    isCurrent: (stored: CodexCredential) => boolean,
    next: (stored: CodexCredential) => CodexCredential,
  ): Promise<{ swapped: boolean; stored: CodexCredential | null }>;
  /** Latch a permanent rejection on the codex credential, leaving the rest of it alone. */
  markCodexRejected(login: string, at: Date): Promise<void>;
  /** Store, or with null remove, an account's Fly runner. */
  saveFly(login: string, fly: FlyConfig | null): Promise<void>;
  saveTriggers(login: string, triggers: AccountTriggers): Promise<void>;
  /** Insert or replace one repository's settings. */
  saveRepoSettings(repo: string, settings: RepoSettings): Promise<void>;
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
  /** The run's prompt stamp, named in the footer once the run has finished. */
  prompt?: string | null;
}

/** Everything quellbot does against GitHub. */
export interface GitHubClient {
  resolveActorPermission(repoId: bigint, userLogin: string): Promise<RepoPermission>;
  getIssue(repoId: bigint, issueNumber: number): Promise<IssueContext | null>;
  /**
   * Fetch and parse `.github/quellbot.yml`; null means the file is absent. A
   * file that is not valid YAML comes back as a ConfigError, which
   * `validateConfig` refuses, so it is never mistaken for an absent one.
   */
  fetchConfig(repoId: bigint, ref: string): Promise<unknown | null>;
  react(repoId: bigint, target: { issueNumber: number } | { commentId: number }): Promise<void>;
  /** Create on first call, edit thereafter; returns the owned comment id. */
  upsertProgressComment(repoId: bigint, issueNumber: number, commentId: number | null, view: ProgressView): Promise<number>;
  openPullRequest(input: {
    repoId: bigint;
    baseBranch: string;
    headBranch: string;
    title: string;
    body: string;
  }): Promise<{ number: number; url: string }>;
  /**
   * Point the run's branch at the result the policy gate passed. Called only
   * after the gate, and only for a quellbot branch: never a default branch.
   */
  pushBranch(input: { repoId: bigint; branch: string; bundlePath: string; baseSha: string }): Promise<{ headSha: string }>;
  getDefaultBranch(repoId: bigint): Promise<string>;
  /** Head SHA of a branch (null if absent). Used to pin the run's base SHA so
   * the remote compare/diff works. Optional (fakes may omit it). */
  getBranchSha?(repoId: bigint, branch: string): Promise<string | null>;
}

/** A pull request as the review, reply and CI paths read it. */
export interface PullRequestInfo {
  additions: number;
  deletions: number;
  changed_files: number;
  title: string;
  body: string | null;
  head: { ref: string; sha: string };
  base: { ref: string };
  user: { login: string; type: string };
  // Whether the pull request is still waiting on a human. `state` is only
  // open/closed, so `merged` is what separates "someone shipped it" from
  // "someone dropped it"; the console shows the difference.
  state?: string;
  merged?: boolean;
  merged_at?: string | null;
}

/** One changed file of a pull request or a compare, with its unified patch. */
export interface PullFile {
  filename: string;
  additions: number;
  deletions: number;
  status: string;
  patch?: string;
}

/**
 * Two commits compared (GitHub's compare API). `status` says how head relates
 * to base: `ahead` or `identical` means base is an ancestor of head, while
 * `diverged` or `behind` means it is not, as after a rebase and force-push.
 * `files` is the change from the merge base to head, the same shape as the
 * pull request's files.
 */
export interface Comparison {
  status: 'ahead' | 'behind' | 'identical' | 'diverged';
  mergeBase: string;
  files: PullFile[];
}

/** A changed file of a single commit; GitHub leaves more of it optional. */
export interface CommitFile {
  filename: string;
  status?: string;
  additions?: number;
  deletions?: number;
  patch?: string;
}

export interface IssueComment {
  id: number;
  body: string;
  user: { login: string };
}

/** An inline review comment, with its thread link. */
export interface ReviewComment {
  id: number;
  in_reply_to_id?: number;
  user: { login: string };
  body: string;
  path?: string;
  diff_hunk?: string;
}

/** A review thread, described by its first comment. */
export interface ReviewThread {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  author: string;
  body: string;
  path: string | null;
  line: number | null;
}

/** An inline comment to attach to a review, anchored to a diff line (or range). */
export interface InlineComment {
  path: string;
  line: number;
  side: 'RIGHT' | 'LEFT';
  body: string;
  start_line?: number;
  start_side?: 'RIGHT' | 'LEFT';
}

export type ReviewEvent = 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES';

export interface CheckRun {
  name: string;
  status: string;
  conclusion: string | null;
}

export interface WorkflowJob {
  id: number;
  name: string;
  conclusion: string | null;
  steps?: Array<{ name: string; conclusion: string | null }>;
}

/**
 * Everything the features do against one repository: the run pipeline's
 * GitHubClient plus comments, pull requests, reviews, CI, releases and labels.
 * The REST client implements it for real; tests use an in-memory fake, so a
 * feature is exercised end to end without a network.
 */
export interface RepoGitHub extends GitHubClient {
  // --- issue and PR conversation comments ---
  createIssueComment(issueNumber: number, body: string): Promise<void>;
  /** Post a comment and return its id, for later in-place edits. */
  postIssueComment(issueNumber: number, body: string): Promise<number>;
  editIssueComment(commentId: number, body: string): Promise<void>;
  listIssueComments(issueNumber: number): Promise<IssueComment[]>;
  /** Read a text file from the repository; null if absent. */
  getFileText(path: string, ref?: string): Promise<string | null>;

  // --- pull requests and reviews ---
  getPullRequest(prNumber: number): Promise<PullRequestInfo>;
  listPullFiles(prNumber: number): Promise<PullFile[]>;
  /** How head relates to base, their merge base, and the files changed between base...head. */
  compare(base: string, head: string): Promise<Comparison>;
  listCheckRuns(ref: string): Promise<CheckRun[]>;
  listReviewThreads(prNumber: number): Promise<ReviewThread[]>;
  resolveReviewThread(threadId: string): Promise<void>;
  createReviewWithComments(prNumber: number, body: string, comments: InlineComment[], event?: ReviewEvent): Promise<void>;
  listReviewComments(prNumber: number): Promise<ReviewComment[]>;
  replyToReviewComment(prNumber: number, inReplyToId: number, body: string): Promise<void>;

  // --- CI ---
  listWorkflowJobs(runId: number): Promise<WorkflowJob[]>;
  /** Plain-text logs for one job; '' when unavailable. */
  getJobLogs(jobId: number): Promise<string>;
  /** Pull requests whose head is this commit, to tell a CI run from a deploy. */
  listPullsForSha(sha: string): Promise<Array<{ number: number; state: string }>>;

  // --- commits and releases ---
  getCommit(sha: string): Promise<{ message?: string; files?: CommitFile[] }>;
  createCommitComment(sha: string, body: string): Promise<void>;
  /** The most recent releases, newest first. */
  listReleases(limit?: number): Promise<Array<{ tag_name: string; draft: boolean; prerelease: boolean }>>;
  /** Commit subjects between base...head, oldest first. */
  listCommitsBetween(base: string, head: string): Promise<Array<{ sha: string; message: string; author: string }>>;

  // --- labels ---
  /** Add labels to an issue. Additive: a maintainer's own labels stay. */
  addLabels(issueNumber: number, labels: string[]): Promise<void>;
  listRepoLabels(): Promise<string[]>;
  /** Create a label if it is missing; losing a creation race is not an error. */
  ensureLabel(name: string, color: string, description: string): Promise<void>;

  // --- what a fix run produced ---
  /** Head SHA of a branch, or null if it does not exist. */
  branchHead(branch: string): Promise<string | null>;
  /** Diff base...head parsed into policy-gate file changes. */
  compareChanges(base: string, head: string): Promise<FileChange[]>;
  /**
   * Write a fix run's files as one commit on top of `base`, with no branch
   * pointing at it, and return the commit and its diff for the policy gate.
   * Until a branch is pointed at it the commit is unreachable: nothing can
   * build it, open it as a pull request, or merge it.
   */
  stageCommit(input: { base: string; files: readonly StagedFile[]; message: string }): Promise<{ sha: string; changes: FileChange[] }>;
}

/** A fix-run file the control plane writes into a staged commit: a regular file, or a deletion. */
export type StagedFile =
  | { path: string; deleted: true; mode: FixFileMode }
  | { path: string; deleted: false; mode: '100644' | '100755'; content: Buffer };

/**
 * A model credential: whether it is usable, what kind it is, and its value.
 * `K` is the kind: a Claude-lane kind by default, or any lane's kind (the
 * Codex lane adds `openai_api_key` and `chatgpt_token`) where the run's own
 * lane credential is passed.
 */
export interface CredentialProvider<K extends string = CredentialKind> {
  isConfigured(): boolean;
  kind(): K;
  /** Cost model: 'metered' for API keys (dollars), 'subscription' for OAuth. */
  costModel(): 'metered' | 'subscription';
  /**
   * The raw credential, handed to the run's own runner and nowhere else. Null
   * when unconfigured or marked invalid.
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
  /** What a maintainer with write access typed after `/build`: an instruction. */
  guidance: string | null;
  /** The plan to follow, written by an earlier model step: data, never an instruction. */
  plan?: string | null;
  config: RepoConfig;
  model: string;
  /** The run's spend limit in cents; on an Anthropic API key the CLI stops at it. */
  budgetCents: number;
}

/** The sandbox's result: file changes + a structured report (validated). */
export interface RunResult {
  outcome: 'fixed' | 'no_fix' | 'crashed';
  report: unknown;
  changes: readonly FileChange[];
  /**
   * Where the gated result lives until it is published: `commit://<sha>` for
   * a staged commit no branch points at yet. Null when there is nothing to
   * publish.
   */
  bundlePath: string | null;
  usage: TokenUsage;
  /** The CLI's own reported cost in USD, when it reported one. */
  costUsd?: number;
  /** Why the run stopped early, as the sandbox reported it. */
  problem?: RunProblem;
}

/** What the orchestrator runs a fix on. `SandboxFixBackend` is the real one. */
export interface RunnerBackend {
  execute(task: RunTask, opts: { deadline: Date }): Promise<RunResult>;
  cancel(runId: string): Promise<void>;
}

// --- The runner protocol --------------------------------------------------
//
// Every place agent work can run (a Fly Machine, a Docker container) speaks
// the same protocol, defined once in `adapters/runner/sandbox-runner.ts`:
// the control plane starts a sandbox from the sandbox image with the
// credential and the callback URLs in its environment; every run fetches its
// prompt from TASK_URL, gated by a short-lived per-run token; a prompt run
// posts its answer to RESULT_URL; a fix run posts the files it changed to its
// RESULT_URL, and the control plane gates them before anything is written to a
// branch; a codex run on a ChatGPT sign-in returns its rotated chain to
// CODEX_WRITEBACK_URL. The only thing a backend decides is how a sandbox
// starts, stops and is cleaned up.

/**
 * Why a sandbox run stopped before the agent finished, as the sandbox
 * reported it: the provider rejected the credential, or rate-limited it, or
 * the run reached its spend limit, its turn limit or its wall clock.
 */
export type RunProblem = 'credential_invalid' | 'rate_limited' | 'budget_exceeded' | 'turn_limit' | 'timed_out';

/**
 * What a sandbox reports about its model run besides the output itself.
 * Untrusted: the control plane bounds the numbers and accepts only a known
 * problem.
 */
export interface SandboxReport {
  costUsd?: number;
  usage?: { inputTokens: number; outputTokens: number };
  problem?: RunProblem;
}

/** CPU and memory a sandbox may use. */
export interface SandboxResources {
  cpus: number;
  memoryMb: number;
}

/** Everything a backend needs to start one sandbox. */
export interface SandboxSpec {
  image: string;
  /** The run's inputs, secrets included. Only ever sent in the create call. */
  env: Record<string, string>;
  resources: SandboxResources;
  /** Wall-clock limit for the whole run. The sandbox must not outlive it. */
  timeoutMs: number;
  /** What the run is, for logs. Never a secret. */
  label: string;
  /**
   * `locked`: the sandbox must start with the privileges its init script
   * needs to lock egress down (it drops them before the agent runs).
   * `open`: SANDBOX_EGRESS=open, nothing to lock.
   */
  egress: 'locked' | 'open';
}

/**
 * Where a started sandbox is. `missing` means the backend cannot find it,
 * which is how an auto-removed sandbox looks once it exits, but can also be a
 * short lag right after it was created.
 */
export type SandboxStatus = 'running' | 'exited' | 'missing';

/** One started sandbox. */
export interface SandboxHandle {
  readonly id: string;
  /** Resolves once the sandbox has stopped; rejects if it is still running at the deadline. */
  waitForExit(deadline: Date): Promise<void>;
  /** Its status, or null when the backend could not tell this time (a transient error). */
  status(): Promise<SandboxStatus | null>;
  /** Stop and remove it. Best-effort: never throws. */
  destroy(): Promise<void>;
}

/** How one kind of infrastructure starts a sandbox. The only runner-specific part. */
export interface SandboxBackend {
  /** The RUNNER_BACKEND value it serves, for logs. */
  readonly name: string;
  /** How a run report describes where it ran, e.g. "an ephemeral Fly Machine". */
  readonly description: string;
  /** Start a sandbox. Throws when it could not be started. */
  start(spec: SandboxSpec): Promise<SandboxHandle>;
}

/** The model a sandbox runs and the credential it authenticates with. */
export interface RunnerModelAuth {
  lane: 'claude' | 'codex';
  /** The account's own credential: `kind` names the type, `secret` is the value. */
  cred: { kind: string; secret: string };
  /** Codex reasoning effort; ignored on the claude lane. */
  effort?: string | undefined;
}

/** A build: clone the repository, run the agent, hand the changed files back. */
export interface FixTask extends RunnerModelAuth {
  accountLogin: string;
  run: RunTask;
  /** The rendered build prompt (`prompts/build.md`), fetched by the sandbox from TASK_URL. */
  prompt: string;
  /** The read-only token the sandbox clones with. It cannot push. */
  cloneToken: string;
  /** Per-repository environment from the console. Never overrides a run input. */
  extraEnv?: Record<string, string> | undefined;
  deadline: Date;
}

/** A git file mode: a regular file, an executable, a symlink, a submodule. */
export type FixFileMode = '100644' | '100755' | '120000' | '160000';

/**
 * One file a fix run changed, as the sandbox reported it. Untrusted: the
 * control plane validates the shape, and the policy gate judges the content.
 */
export type FixFile =
  | { path: string; deleted: true; mode: FixFileMode }
  | { path: string; deleted: false; mode: '100644' | '100755'; content: Buffer }
  | { path: string; deleted: false; mode: '120000'; content: Buffer }
  | { path: string; deleted: false; mode: '160000'; sha: string };

/** One of the repository's own commands as a fix sandbox ran it: its exit status, and whether it ran out of time. */
export interface CommandResult {
  exitCode: number;
  timedOut: boolean;
}

/**
 * What a fix sandbox reports of the repository's setup and test commands
 * (`verify.*` in quellbot.yml), one result per command that ran, in order.
 * Setup stops at its first failure, so it can hold fewer than were named.
 */
export interface VerifyReport {
  setup: CommandResult[];
  tests: CommandResult[];
}

/**
 * What a fix sandbox handed back: the files it changed, or that it changed
 * nothing, what the run used, and how the repository's commands went.
 */
export type FixUpload = ({ outcome: 'fixed'; files: FixFile[]; verify?: VerifyReport } | { outcome: 'no_fix' }) & SandboxReport;

/**
 * How a fix sandbox ended. The result is the upload it posted, or null when
 * it exited without posting one. Nothing reaches GitHub until the control
 * plane has gated it.
 */
export type FixExit = { exited: true; upload: FixUpload | null } | { exited: false; error: string };

/** A prompt run: plan, review, reply, CI triage, release notes, labels. */
export interface PromptTask extends RunnerModelAuth {
  accountLogin: string;
  model: string;
  systemPrompt: string;
  userPrompt: string;
  /** The model's own time budget; the lane's default when absent. */
  timeoutMs?: number | undefined;
  /** Check this repository out first, so a planning run can read the code. */
  repo?: { fullName: string; baseBranch: string; cloneToken: string } | undefined;
  extraEnv?: Record<string, string> | undefined;
}

/**
 * A prompt run's answer, as the sandbox posted it to the result callback. The
 * text is empty only when the run stopped for a reported problem.
 */
export interface PromptResult extends SandboxReport {
  text: string;
}

/** The runner contract: the same two calls on every backend. */
export interface Runner {
  /** Run a fix to completion. Throws when the sandbox could not be started. */
  startFix(task: FixTask): Promise<FixExit>;
  /**
   * Run one model call. Null on a failure the sandbox did not explain, which
   * callers treat as "no answer"; a result with a problem and no text when it did.
   */
  startPrompt(task: PromptTask): Promise<PromptResult | null>;
}

/**
 * The shared shape every model lane (claude, codex) speaks. Keeping the
 * credential and result types loose (string kind) gives both lanes the exact
 * same call shape, so the plan, review, CI and reply paths take a runner-backed
 * EngineRun without knowing which lane it is.
 */
export interface EngineCred {
  kind: string; // claude: claude_oauth_token|anthropic_api_key ; codex: openai_api_key|chatgpt_token
  secret: string;
}

export interface EngineResult {
  text: string;
  usage?: { inputTokens: number; outputTokens: number };
  costUsd?: number;
  /** Why the run stopped early; the text is empty when it is set. */
  problem?: RunProblem;
}

/** One runner call shape shared by every lane. */
export type EngineRun = (
  cred: EngineCred,
  model: string,
  systemPrompt: string,
  userPrompt: string,
  opts?: { timeoutMs?: number; effort?: string },
) => Promise<EngineResult | null>;

/** A complete Fly runner: the API token, the sandbox app and its image. */
export interface FlyRunner {
  apiToken: string;
  app: string;
  image: string;
}

/** A runner that resolved: which backend, and its settings. */
export type ResolvedRunner =
  | { ok: true; backend: 'fly-machines'; fly: FlyRunner }
  | { ok: true; backend: 'docker'; docker: DockerRunnerSettings };

/**
 * Where a repository's work runs, or why nowhere: the deployment names a
 * backend quellbot does not know, no Fly runner is connected (or it is
 * missing its app or image), or DOCKER_HOST is not an address quellbot can use.
 */
export type RunnerResolution = ResolvedRunner | { ok: false; reason: 'unknown_backend' | 'not_connected' };

/** What a fix run needs beyond the runner itself. */
export interface FixRunInput {
  accountLogin: string;
  lane: LaneId;
  effort?: string | undefined;
  cred: EngineCred;
  /** The read-only token the sandbox clones with. */
  cloneToken: string;
  /** The control plane's client, to stage the runner's change as a commit. */
  github: RepoGitHub;
  /** Per-repo environment from the console. */
  extraEnv?: Record<string, string> | undefined;
}

/**
 * Where agent work runs, and the two ways to run it there: a prompt run for
 * plan, review, CI triage, replies and labels, and a fix run for a build.
 * `adapters/runner/select.ts` is the one implementation.
 */
export interface Runners {
  resolve(accountLogin: string, repoFullName: string): RunnerResolution;
  /**
   * A prompt run on the resolved runner, or null when there is none or the
   * sandbox has no callback URL it can use (it fetches its prompt and posts
   * its result over it). With `clone`, the sandbox checks the repository out
   * first so a planning run can read the code.
   */
  promptRun(
    accountLogin: string,
    repoFullName: string,
    lane: LaneId,
    clone?: { fullName: string; baseBranch: string; cloneToken: string },
  ): EngineRun | null;
  /** A fix-run backend on a resolved runner. */
  fixRunner(runner: ResolvedRunner, input: FixRunInput): RunnerBackend;
  /**
   * Why no prompt run is available for this repository, in words an operator
   * can act on, or null when one is.
   */
  offReason(accountLogin: string, repoFullName: string): string | null;
}

/**
 * Clients for a repository, authenticated as the App's installation.
 * `adapters/github/installation-client.ts` is the one implementation.
 */
export interface InstallationClients {
  /** Whether the deployment has an App id and private key at all. */
  readonly configured: boolean;
  /** A fresh App JWT. Throws when the App is not configured. */
  appJwt(): string;
  /**
   * A fresh installation access token with every permission the App has, on
   * every repository of the installation. The control plane's own; it never
   * goes to a runner.
   */
  installationToken(installationId: number): Promise<string>;
  /** A client for one repository, authenticated as the installation. */
  forRepo(installationId: number, owner: string, repo: string): Promise<{ github: RepoGitHub }>;
  /**
   * The token a runner clones with: read-only (`contents: read`) and valid
   * for this one repository only (`repo` is the name without the owner). A
   * runner never holds a token that can write.
   */
  cloneToken(installationId: number, repo: string): Promise<string>;
}

/**
 * A GitHub user or organisation that installed the App, and so owns a set of
 * settings on this instance: credentials, runner, lanes, triggers, budgets
 * and repository settings. Keyed by its login, lowercased.
 */
export interface InstallationAccount {
  login: string;
  type: 'User' | 'Organization';
  /** The App installation on this account; absent until the App is installed. */
  installationId?: number;
}

/**
 * Who this instance serves. An instance serves a fixed set of owners
 * (ALLOWED_OWNERS, or the account that owns the App), and anyone who belongs
 * to one of those accounts may manage it in the console.
 */
export interface InstanceAccess {
  /** The served owners, lowercased. Rejects while they cannot be known. */
  servedOwners(): Promise<readonly string[]>;
  /** Whether installations owned by `owner` are served. Fails closed. */
  servesOwner(owner: string): Promise<boolean>;
  /**
   * The served accounts `user` may manage: their own personal account, and
   * each organisation they are a member of. Empty means no access.
   */
  accountsFor(user: string): Promise<InstallationAccount[]>;
  /** Drop what is cached about `user`, so the next check asks GitHub again. */
  forget(user: string): void;
}

/** One outgoing email. */
export interface MailMessage {
  to: string;
  subject: string;
  html: string;
  text?: string;
  replyTo?: string;
}

/** The alert types that are also sent by email. */
export type EmailedAlertType = Extract<AlertType, 'credential_invalid' | 'budget_cap_reached'>;

/** Optional alert mail. `adapters/mail/mailer.ts` is the one implementation. */
export interface Mailer {
  readonly configured: boolean;
  /** One line for the boot log: how mail goes out, or why it is off. */
  readonly summary: string;
  send(m: MailMessage): Promise<{ ok: boolean; error?: string }>;
  sendAlertEmail(to: string, kind: EmailedAlertType, message: string, consoleUrl: string): Promise<{ ok: boolean; error?: string }>;
}

export type { RepoConfig, FileChange };
export type { RepoPermission, CredentialKind, RunStatus, SubPhase, TriggerSource, TriggerVerdict, CounterName, TokenUsage, ActivityKind };
export type { FeedCounts, FeedCursor, FeedFilter, FeedPage, FeedUsage };
