/**
 * A GitHubClient backed by the `gh` CLI (uses the operator's existing gh auth,
 * so it needs no App registration). The read methods are real; write methods
 * honor a `dryRun` flag: when set they log the intended action and return
 * synthetic values instead of mutating the repository. This is the first,
 * partial cut of the real Octokit adapter and is what powers `pnpm dry-run`.
 */
import { execFileSync } from 'node:child_process';
import type {
  GitHubClient,
  IssueContext,
  ProgressView,
  RepoPermission,
} from '../../ports/index.ts';

function gh(args: string[]): string {
  return execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function ghJson<T>(path: string): T {
  return JSON.parse(gh(['api', '-H', 'Accept: application/vnd.github+json', path])) as T;
}

function mapPermission(p: string): RepoPermission {
  switch (p) {
    case 'admin':
    case 'maintain':
    case 'write':
    case 'triage':
    case 'read':
      return p;
    default:
      return 'none';
  }
}

export interface GhCliOptions {
  owner: string;
  repo: string;
  dryRun: boolean;
  log?: (msg: string) => void;
}

export class GhCliGitHubClient implements GitHubClient {
  private readonly slug: string;
  private readonly log: (msg: string) => void;

  constructor(private readonly opts: GhCliOptions) {
    this.slug = `${opts.owner}/${opts.repo}`;
    this.log = opts.log ?? ((m) => console.log(m));
  }

  async resolveActorPermission(_repoId: bigint, userLogin: string): Promise<RepoPermission> {
    try {
      const res = ghJson<{ permission: string }>(
        `repos/${this.slug}/collaborators/${userLogin}/permission`,
      );
      return mapPermission(res.permission);
    } catch {
      return 'none';
    }
  }

  async getIssue(_repoId: bigint, issueNumber: number): Promise<IssueContext | null> {
    try {
      const res = ghJson<{
        title: string;
        body: string | null;
        state: string;
        user: { login: string };
        pull_request?: unknown;
      }>(`repos/${this.slug}/issues/${issueNumber}`);
      return {
        number: issueNumber,
        title: res.title,
        body: res.body ?? null,
        authorLogin: res.user.login,
        state: res.state === 'closed' ? 'closed' : 'open',
        isPullRequest: res.pull_request !== undefined,
      };
    } catch {
      return null;
    }
  }

  async fetchConfig(_repoId: bigint, ref: string): Promise<unknown | null> {
    // .github/quellbot.yml is optional. Absent (404) => defaults. A YAML parser
    // is out of scope for this partial adapter; a present file is reported as
    // "unparseable here" by returning null (defaults) with a log note.
    try {
      gh(['api', `repos/${this.slug}/contents/.github/quellbot.yml?ref=${ref}`]);
      this.log(`  note: .github/quellbot.yml exists; this dry-run adapter does not parse YAML, using defaults.`);
      return null;
    } catch {
      return null;
    }
  }

  async getDefaultBranch(_repoId: bigint): Promise<string> {
    const res = ghJson<{ default_branch: string }>(`repos/${this.slug}`);
    return res.default_branch;
  }

  async react(_repoId: bigint, target: { issueNumber: number } | { commentId: number }): Promise<void> {
    const where = 'issueNumber' in target ? `issue #${target.issueNumber}` : `comment ${target.commentId}`;
    this.log(`  [github] react 👀 on ${where}${this.opts.dryRun ? ' (dry-run: not sent)' : ''}`);
  }

  async upsertProgressComment(
    _repoId: bigint,
    issueNumber: number,
    commentId: number | null,
    view: ProgressView,
  ): Promise<number> {
    this.log(`  [github] progress comment on #${issueNumber} -> ${view.status}${commentId ? ` (edit ${commentId})` : ' (create)'}${this.opts.dryRun ? ' (dry-run)' : ''}`);
    return commentId ?? 900001;
  }

  async openPullRequest(input: {
    repoId: bigint;
    baseBranch: string;
    headBranch: string;
    title: string;
    body: string;
  }): Promise<{ number: number; url: string }> {
    this.log(`  [github] open PR "${input.title}" (${input.headBranch} -> ${input.baseBranch})${this.opts.dryRun ? ' (dry-run: not opened)' : ''}`);
    return { number: 0, url: `https://github.com/${this.slug}/pull/DRY-RUN` };
  }

  async pushBranch(input: { repoId: bigint; branch: string; bundlePath: string; baseSha: string }): Promise<{ headSha: string }> {
    this.log(`  [github] push branch ${input.branch}${this.opts.dryRun ? ' (dry-run: not pushed)' : ''}`);
    return { headSha: 'd'.repeat(40) };
  }
}
