/**
 * Test doubles for the ports. These are fakes (configurable, in-memory), not
 * mocks: they behave like the real thing closely enough to drive the whole
 * pipeline in the end-to-end test.
 */
import type {
  Clock,
  CredentialProvider,
  GitHubClient,
  IssueContext,
  ProgressView,
  RepoPermission,
  RunnerBackend,
  RunResult,
  RunTask,
} from '../src/ports/index.ts';
import type { CredentialKind } from '../src/domain/types.ts';

export class FixedClock implements Clock {
  constructor(private t: Date) {}
  now(): Date {
    return new Date(this.t.getTime());
  }
  advance(ms: number): void {
    this.t = new Date(this.t.getTime() + ms);
  }
}

export class StaticCredential implements CredentialProvider {
  constructor(
    private readonly configured: boolean,
    private readonly credKind: CredentialKind = 'claude_oauth_token',
  ) {}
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

  constructor(private readonly opts: FakeGitHubOptions = {}) {}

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
  async upsertProgressComment(
    _repoId: bigint,
    _issueNumber: number,
    commentId: number | null,
    view: ProgressView,
  ): Promise<number> {
    this.progressViews.push(view);
    return commentId ?? ++this.commentsCreated;
  }
  async openPullRequest(input: { baseBranch: string; headBranch: string; title: string; body: string }): Promise<{ number: number; url: string }> {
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

export class FakeRunner implements RunnerBackend {
  lastTask: RunTask | null = null;
  canceled = false;
  constructor(private readonly result: RunResult) {}
  async execute(task: RunTask): Promise<RunResult> {
    this.lastTask = task;
    return this.result;
  }
  async cancel(): Promise<void> {
    this.canceled = true;
  }
}
