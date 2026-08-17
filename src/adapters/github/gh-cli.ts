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
import { renderProgressComment } from '../../orchestrator/render.ts';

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
    if (this.opts.dryRun) {
      this.log(`  [github] react 👀 on ${where} (dry-run: not sent)`);
      return;
    }
    if ('issueNumber' in target) {
      gh(['api', '--method', 'POST', `repos/${this.slug}/issues/${target.issueNumber}/reactions`, '-f', 'content=eyes']);
    }
  }

  async upsertProgressComment(
    _repoId: bigint,
    issueNumber: number,
    commentId: number | null,
    view: ProgressView,
  ): Promise<number> {
    const body = renderProgressComment(view as Parameters<typeof renderProgressComment>[0]);
    if (this.opts.dryRun) {
      this.log(`  [github] progress comment on #${issueNumber} -> ${view.status}${commentId ? ` (edit ${commentId})` : ' (create)'} (dry-run)`);
      return commentId ?? 900001;
    }
    if (commentId) {
      gh(['api', '--method', 'PATCH', `repos/${this.slug}/issues/comments/${commentId}`, '-f', `body=${body}`]);
      return commentId;
    }
    const created = JSON.parse(gh(['api', '--method', 'POST', `repos/${this.slug}/issues/${issueNumber}/comments`, '-f', `body=${body}`])) as { id: number };
    return created.id;
  }

  async openPullRequest(input: {
    repoId: bigint;
    baseBranch: string;
    headBranch: string;
    title: string;
    body: string;
  }): Promise<{ number: number; url: string }> {
    if (this.opts.dryRun) {
      this.log(`  [github] open PR "${input.title}" (${input.headBranch} -> ${input.baseBranch}) (dry-run: not opened)`);
      return { number: 0, url: `https://github.com/${this.slug}/pull/DRY-RUN` };
    }
    const created = JSON.parse(
      gh([
        'api', '--method', 'POST', `repos/${this.slug}/pulls`,
        '-f', `title=${input.title}`,
        '-f', `body=${input.body}`,
        '-f', `head=${input.headBranch}`,
        '-f', `base=${input.baseBranch}`,
      ]),
    ) as { number: number; html_url: string };
    this.log(`  [github] opened PR #${created.number}: ${created.html_url}`);
    return { number: created.number, url: created.html_url };
  }

  async pushBranch(input: { repoId: bigint; branch: string; bundlePath: string; baseSha: string }): Promise<{ headSha: string }> {
    if (this.opts.dryRun) {
      this.log(`  [github] push branch ${input.branch} (dry-run: not pushed)`);
      return { headSha: 'd'.repeat(40) };
    }
    // bundlePath is the local clone directory (LocalClaudeRunner). Push its HEAD
    // to the target branch name on the origin.
    gh(['api', 'user', '--jq', '.login']); // ensure auth is live before pushing
    execFileSync('git', ['-C', input.bundlePath, 'push', '--force-with-lease', 'origin', `HEAD:refs/heads/${input.branch}`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const headSha = execFileSync('git', ['-C', input.bundlePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    this.log(`  [github] pushed ${input.branch} (${headSha.slice(0, 12)})`);
    return { headSha };
  }
}
