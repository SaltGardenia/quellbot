/**
 * Test doubles for the ports. These are fakes (configurable, in-memory), not
 * mocks: they behave like the real thing closely enough to drive the whole
 * pipeline in the end-to-end test.
 */
import type {
  CheckRun,
  Clock,
  CommitFile,
  Comparison,
  CredentialProvider,
  FileChange,
  GitHubClient,
  InlineComment,
  IssueComment,
  IssueContext,
  ProgressView,
  PullFile,
  PullRequestInfo,
  RepoGitHub,
  RepoPermission,
  ReviewComment,
  ReviewEvent,
  ReviewThread,
  RunnerBackend,
  RunResult,
  RunTask,
  StagedFile,
  WorkflowJob,
} from '../src/ports/index.ts';
import type { CredentialKind } from '../src/domain/types.ts';

/** Swap global fetch for the test's stub, restoring it afterwards. */
export async function withFetch(
  stub: (url: string, opts: { method?: string; body?: string }) => Response | Promise<Response>,
  body: () => Promise<void>,
): Promise<void> {
  const orig = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL, opts?: { method?: string; body?: string }) =>
    stub(String(url), opts ?? {})) as typeof fetch;
  try {
    await body();
  } finally {
    globalThis.fetch = orig;
  }
}

export class FixedClock implements Clock {
  private t: Date;

  constructor(t: Date) {
    this.t = t;
  }
  now(): Date {
    return new Date(this.t.getTime());
  }
  set(t: Date): void {
    this.t = t;
  }
  advance(ms: number): void {
    this.t = new Date(this.t.getTime() + ms);
  }
}

export class StaticCredential implements CredentialProvider {
  private readonly configured: boolean;
  private readonly credKind: CredentialKind;

  constructor(configured: boolean, credKind: CredentialKind = 'claude_oauth_token') {
    this.configured = configured;
    this.credKind = credKind;
  }
  isConfigured(): boolean {
    return this.configured;
  }
  kind(): CredentialKind {
    return this.credKind;
  }
  costModel(): 'metered' | 'subscription' {
    return this.credKind === 'anthropic_api_key' ? 'metered' : 'subscription';
  }
  secret(): string | null {
    return this.configured ? 'test-secret' : null;
  }
  markInvalid(): void {
    /* no-op for tests */
  }
}

export interface FakeGitHubOptions {
  permissions?: Record<string, RepoPermission>;
  issue?: IssueContext | null;
  rawConfig?: unknown | null;
  defaultBranch?: string;
}

export class FakeGitHub implements GitHubClient {
  reactions = 0;
  progressViews: ProgressView[] = [];
  pushed: { branch: string; baseSha: string }[] = [];
  prs: { title: string; body: string; headBranch: string }[] = [];
  /** How many comments this fake has had to create. A run that edits an
   *  existing progress comment never increments it. */
  commentsCreated = 1000;

  private readonly opts: FakeGitHubOptions;

  constructor(opts: FakeGitHubOptions = {}) {
    this.opts = opts;
  }

  async resolveActorPermission(_repoId: bigint, userLogin: string): Promise<RepoPermission> {
    return this.opts.permissions?.[userLogin] ?? 'none';
  }
  async getIssue(_repoId: bigint, issueNumber: number): Promise<IssueContext | null> {
    if (this.opts.issue === undefined) {
      return { number: issueNumber, title: 'Bug', body: null, authorLogin: 'someone', state: 'open', isPullRequest: false };
    }
    return this.opts.issue;
  }
  async fetchConfig(): Promise<unknown | null> {
    return this.opts.rawConfig ?? null;
  }
  async react(): Promise<void> {
    this.reactions += 1;
  }
  async upsertProgressComment(_repoId: bigint, _issueNumber: number, commentId: number | null, view: ProgressView): Promise<number> {
    this.progressViews.push(view);
    return commentId ?? ++this.commentsCreated;
  }
  async openPullRequest(input: {
    baseBranch: string;
    headBranch: string;
    title: string;
    body: string;
  }): Promise<{ number: number; url: string }> {
    this.prs.push({ title: input.title, body: input.body, headBranch: input.headBranch });
    return { number: 42, url: 'https://github.com/acme/repo/pull/42' };
  }
  async pushBranch(input: { branch: string; baseSha: string }): Promise<{ headSha: string }> {
    this.pushed.push({ branch: input.branch, baseSha: input.baseSha });
    return { headSha: 'a'.repeat(40) };
  }
  async getDefaultBranch(): Promise<string> {
    return this.opts.defaultBranch ?? 'main';
  }
}

/** A commit graph: commit sha to its parents and the files it changed; branch name to sha. */
export interface FakeHistory {
  commits: Record<string, { parents: string[]; files?: PullFile[] }>;
  branches?: Record<string, string>;
}

/** Every commit reachable from `sha`, nearest first (breadth first), itself included. */
function reachable(history: FakeHistory, sha: string): string[] {
  const seen: string[] = [];
  const queue = [sha];
  while (queue.length) {
    const c = queue.shift()!;
    if (seen.includes(c)) continue;
    seen.push(c);
    queue.push(...(history.commits[c]?.parents ?? []));
  }
  return seen;
}

/** What GitHub's compare API answers for base...head on this history. */
export function compareHistory(history: FakeHistory, base: string, head: string): Comparison {
  const from = history.branches?.[base] ?? base;
  const to = history.branches?.[head] ?? head;
  const ofBase = reachable(history, from);
  const ofHead = reachable(history, to);
  const mergeBase = ofHead.find((c) => ofBase.includes(c)) ?? '';
  const status = from === to ? 'identical' : ofHead.includes(from) ? 'ahead' : ofBase.includes(to) ? 'behind' : 'diverged';
  const shared = reachable(history, mergeBase);
  const files = ofHead
    .filter((c) => !shared.includes(c))
    .reverse()
    .flatMap((c) => history.commits[c]?.files ?? []);
  return { status, mergeBase, files };
}

/** What a FakeRepoGitHub answers with; everything defaults to empty. */
export interface FakeRepoData extends FakeGitHubOptions {
  pr?: PullRequestInfo;
  files?: PullFile[];
  /**
   * The repository's history, for the compare API: each commit's parents and
   * the files it changed, and where each branch points. A test describes what
   * happened (a push, a rebase) and the fake answers compares from it.
   */
  history?: FakeHistory;
  threads?: ReviewThread[];
  checkRuns?: CheckRun[];
  reviewComments?: ReviewComment[];
  jobs?: WorkflowJob[];
  logs?: string;
  pullsForSha?: Array<{ number: number; state: string }>;
  commit?: { message?: string; files?: CommitFile[] };
  releases?: Array<{ tag_name: string; draft: boolean; prerelease: boolean }>;
  commits?: Array<{ sha: string; message: string; author: string }>;
  repoLabels?: string[];
  /** Repository files by path, for conventions and whole-file review context. */
  fileText?: Record<string, string>;
  /** Comments already on an issue or PR, by number. */
  existingComments?: Record<number, IssueComment[]>;
}

/**
 * A fake of the whole repository-facing GitHub surface the features use.
 * It records every write (comments, reviews, labels, resolved threads) so a
 * test asserts what quellbot said and did, not how.
 */
export class FakeRepoGitHub extends FakeGitHub implements RepoGitHub {
  /** Every comment posted on an issue or PR, in order. Edits replace the body. */
  comments: Array<{ id: number; issue: number; body: string }> = [];
  commitComments: Array<{ sha: string; body: string }> = [];
  reviews: Array<{ pr: number; body: string; comments: InlineComment[]; event: ReviewEvent }> = [];
  replies: Array<{ pr: number; inReplyTo: number; body: string }> = [];
  labelsAdded: Array<{ issue: number; labels: string[] }> = [];
  labelsCreated: string[] = [];
  resolvedThreads: string[] = [];
  private nextId = 5000;

  private readonly data: FakeRepoData;

  constructor(data: FakeRepoData = {}) {
    super(data);
    this.data = data;
  }

  /** The bodies of every comment posted on one issue or PR. */
  commentsOn(issue: number): string[] {
    return this.comments.filter((c) => c.issue === issue).map((c) => c.body);
  }

  async createIssueComment(issue: number, body: string): Promise<void> {
    this.comments.push({ id: ++this.nextId, issue, body });
  }
  async postIssueComment(issue: number, body: string): Promise<number> {
    const id = ++this.nextId;
    this.comments.push({ id, issue, body });
    return id;
  }
  async editIssueComment(id: number, body: string): Promise<void> {
    const c = this.comments.find((x) => x.id === id);
    if (!c) throw new Error(`no comment ${id}`);
    c.body = body;
  }
  async listIssueComments(issue: number): Promise<IssueComment[]> {
    const posted = this.comments
      .filter((c) => c.issue === issue)
      .map((c) => ({ id: c.id, body: c.body, user: { login: 'quellbot[bot]' } }));
    return [...(this.data.existingComments?.[issue] ?? []), ...posted];
  }
  async getFileText(path: string): Promise<string | null> {
    return this.data.fileText?.[path] ?? null;
  }
  async getPullRequest(n: number): Promise<PullRequestInfo> {
    return (
      this.data.pr ?? {
        additions: 1,
        deletions: 0,
        changed_files: 1,
        title: `PR ${n}`,
        body: null,
        head: { ref: 'feature', sha: 'h'.repeat(40) },
        base: { ref: 'main' },
        user: { login: 'dev', type: 'User' },
      }
    );
  }
  async listPullFiles(): Promise<PullFile[]> {
    return this.data.files ?? [];
  }
  async compare(base: string, head: string): Promise<Comparison> {
    return compareHistory(this.data.history ?? { commits: {} }, base, head);
  }
  async listCheckRuns(): Promise<CheckRun[]> {
    return this.data.checkRuns ?? [];
  }
  async listReviewThreads(): Promise<ReviewThread[]> {
    return this.data.threads ?? [];
  }
  async resolveReviewThread(id: string): Promise<void> {
    this.resolvedThreads.push(id);
  }
  async createReviewWithComments(pr: number, body: string, comments: InlineComment[], event: ReviewEvent = 'COMMENT'): Promise<void> {
    this.reviews.push({ pr, body, comments, event });
  }
  async listReviewComments(): Promise<ReviewComment[]> {
    return this.data.reviewComments ?? [];
  }
  async replyToReviewComment(pr: number, inReplyTo: number, body: string): Promise<void> {
    this.replies.push({ pr, inReplyTo, body });
  }
  async listWorkflowJobs(): Promise<WorkflowJob[]> {
    return this.data.jobs ?? [];
  }
  async getJobLogs(): Promise<string> {
    return this.data.logs ?? '';
  }
  async listPullsForSha(): Promise<Array<{ number: number; state: string }>> {
    return this.data.pullsForSha ?? [];
  }
  async getCommit(): Promise<{ message?: string; files?: CommitFile[] }> {
    return this.data.commit ?? { files: [] };
  }
  async createCommitComment(sha: string, body: string): Promise<void> {
    this.commitComments.push({ sha, body });
  }
  async listReleases(): Promise<Array<{ tag_name: string; draft: boolean; prerelease: boolean }>> {
    return this.data.releases ?? [];
  }
  async listCommitsBetween(): Promise<Array<{ sha: string; message: string; author: string }>> {
    return this.data.commits ?? [];
  }
  async addLabels(issue: number, labels: string[]): Promise<void> {
    this.labelsAdded.push({ issue, labels });
  }
  async listRepoLabels(): Promise<string[]> {
    return this.data.repoLabels ?? [];
  }
  async ensureLabel(name: string): Promise<void> {
    this.labelsCreated.push(name);
  }
  async branchHead(): Promise<string | null> {
    return 'b'.repeat(40);
  }
  async compareChanges(_base: string, _head: string): Promise<FileChange[]> {
    return [];
  }
  /** Every commit a fix run staged, in order. */
  staged: Array<{ base: string; files: readonly StagedFile[]; message: string }> = [];
  async stageCommit(input: {
    base: string;
    files: readonly StagedFile[];
    message: string;
  }): Promise<{ sha: string; changes: FileChange[] }> {
    this.staged.push(input);
    const sha = 'c'.repeat(40);
    return { sha, changes: await this.compareChanges(input.base, sha) };
  }
}

export class FakeRunner implements RunnerBackend {
  lastTask: RunTask | null = null;
  canceled = false;
  private readonly result: RunResult;

  constructor(result: RunResult) {
    this.result = result;
  }
  async execute(task: RunTask): Promise<RunResult> {
    this.lastTask = task;
    return this.result;
  }
  async cancel(): Promise<void> {
    this.canceled = true;
  }
}

/**
 * OpenAI API keys in each format, built at run time so that no key-shaped
 * literal sits in the source for the repository's own secret scan to flag.
 */
export function fakeOpenAiKeys(): Record<string, string> {
  const body = 'Ab3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dF3hJ5kL7nP9rS1uV3xY5';
  return {
    project: `sk-${'proj'}-${body}_${body}`,
    serviceAccount: `sk-${'svcacct'}-${body}-${body}`,
    admin: `sk-${'admin'}-${body}`,
    legacy: `sk-${body.slice(0, 48)}`,
  };
}
