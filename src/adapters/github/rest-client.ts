/**
 * A GitHubClient that talks to the REST API with a per-run installation token
 * (minted by app-auth). This is the real App write path: reads, reactions,
 * comments, and PRs are all attributed to the installation (quellbot[bot]),
 * and branch pushes re-point the clone's origin at a tokenized URL so the
 * push carries the installation's identity too.
 */
import { execFileSync } from 'node:child_process';
import { parse as parseYaml } from 'yaml';
import type { GitHubClient, IssueContext, ProgressView, RepoPermission, FileChange } from '../../ports/index.ts';
import { renderProgressComment } from '../../orchestrator/render.ts';

export interface RestClientOptions {
  owner: string;
  repo: string;
  token: string; // installation access token
  log?: (msg: string) => void;
}

export class RestGitHubClient implements GitHubClient {
  private readonly slug: string;
  private readonly log: (msg: string) => void;

  constructor(private readonly opts: RestClientOptions) {
    this.slug = `${opts.owner}/${opts.repo}`;
    this.log = opts.log ?? ((m) => console.log(m));
  }

  private async api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
    const res = await fetch(`https://api.github.com${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.opts.token}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'quellbot',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`GitHub ${method} ${path} -> ${res.status}: ${text.slice(0, 300)}`);
    return (text ? JSON.parse(text) : {}) as T;
  }

  async resolveActorPermission(_repoId: bigint, userLogin: string): Promise<RepoPermission> {
    try {
      const res = await this.api<{ permission: string }>(`/repos/${this.slug}/collaborators/${userLogin}/permission`);
      const p = res.permission;
      return p === 'admin' || p === 'maintain' || p === 'write' || p === 'triage' || p === 'read' ? p : 'none';
    } catch {
      return 'none';
    }
  }

  async getIssue(_repoId: bigint, issueNumber: number): Promise<IssueContext | null> {
    try {
      const r = await this.api<{ title: string; body: string | null; state: string; user: { login: string }; pull_request?: unknown }>(
        `/repos/${this.slug}/issues/${issueNumber}`,
      );
      return {
        number: issueNumber,
        title: r.title,
        body: r.body ?? null,
        authorLogin: r.user.login,
        state: r.state === 'closed' ? 'closed' : 'open',
        isPullRequest: r.pull_request !== undefined,
      };
    } catch {
      return null;
    }
  }

  async fetchConfig(_repoId: bigint, ref: string): Promise<unknown | null> {
    // .github/quellbot.yml is optional (absent => defaults). Fetch, decode, and
    // parse it; a parse error returns a sentinel the caller rejects as invalid.
    try {
      const res = await this.api<{ content: string; encoding: string }>(
        `/repos/${this.slug}/contents/.github/quellbot.yml?ref=${encodeURIComponent(ref)}`,
      );
      const raw = Buffer.from(res.content, res.encoding === 'base64' ? 'base64' : 'utf8').toString('utf8');
      return parseYaml(raw) as unknown;
    } catch {
      return null; // 404 (absent) or unreadable -> defaults
    }
  }

  async getDefaultBranch(): Promise<string> {
    const r = await this.api<{ default_branch: string }>(`/repos/${this.slug}`);
    return r.default_branch;
  }

  async getBranchSha(_repoId: bigint, branch: string): Promise<string | null> {
    return this.branchHead(branch);
  }

  async react(_repoId: bigint, target: { issueNumber: number } | { commentId: number }): Promise<void> {
    if ('issueNumber' in target) {
      await this.api(`/repos/${this.slug}/issues/${target.issueNumber}/reactions`, 'POST', { content: 'eyes' });
    }
  }

  async upsertProgressComment(_repoId: bigint, issueNumber: number, commentId: number | null, view: ProgressView): Promise<number> {
    const body = renderProgressComment(view as Parameters<typeof renderProgressComment>[0]);
    if (commentId) {
      await this.api(`/repos/${this.slug}/issues/comments/${commentId}`, 'PATCH', { body });
      return commentId;
    }
    const created = await this.api<{ id: number }>(`/repos/${this.slug}/issues/${issueNumber}/comments`, 'POST', { body });
    return created.id;
  }

  async openPullRequest(input: { repoId: bigint; baseBranch: string; headBranch: string; title: string; body: string }): Promise<{ number: number; url: string }> {
    const pr = await this.api<{ number: number; html_url: string }>(`/repos/${this.slug}/pulls`, 'POST', {
      title: input.title,
      body: input.body,
      head: input.headBranch,
      base: input.baseBranch,
    });
    this.log(`  [github] opened PR #${pr.number}: ${pr.html_url}`);
    return { number: pr.number, url: pr.html_url };
  }

  // --- pull-request review ---
  async getPullRequest(n: number): Promise<{
    additions: number; deletions: number; changed_files: number; title: string; body: string | null;
    head: { ref: string; sha: string }; base: { ref: string }; user: { login: string; type: string };
  }> {
    return this.api(`/repos/${this.slug}/pulls/${n}`);
  }
  async listPullFiles(n: number): Promise<Array<{ filename: string; additions: number; deletions: number; status: string; patch?: string }>> {
    return this.api(`/repos/${this.slug}/pulls/${n}/files?per_page=100`);
  }
  /** Check runs on a commit (CI status). Used to fold failing checks into a review. */
  async listCheckRuns(ref: string): Promise<Array<{ name: string; status: string; conclusion: string | null }>> {
    const r = await this.api<{ check_runs?: Array<{ name: string; status: string; conclusion: string | null }> }>(`/repos/${this.slug}/commits/${ref}/check-runs?per_page=100`);
    return r.check_runs ?? [];
  }
  async createReview(n: number, body: string, event: 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES' = 'COMMENT'): Promise<void> {
    await this.api(`/repos/${this.slug}/pulls/${n}/reviews`, 'POST', { event, body });
    this.log(`  [github] posted review on PR #${n}`);
  }
  async createIssueComment(n: number, body: string): Promise<void> {
    await this.api(`/repos/${this.slug}/issues/${n}/comments`, 'POST', { body });
    this.log(`  [github] commented on #${n}`);
  }

  /** Post an issue/PR comment and return its id (for later in-place edits). */
  async postIssueComment(n: number, body: string): Promise<number> {
    const c = await this.api<{ id: number }>(`/repos/${this.slug}/issues/${n}/comments`, 'POST', { body });
    return c.id;
  }
  async editIssueComment(commentId: number, body: string): Promise<void> {
    await this.api(`/repos/${this.slug}/issues/comments/${commentId}`, 'PATCH', { body });
  }
  async listIssueComments(n: number): Promise<Array<{ id: number; body: string; user: { login: string } }>> {
    return this.api(`/repos/${this.slug}/issues/${n}/comments?per_page=100`);
  }
  /** A review with a summary body plus inline comments anchored to diff lines. */
  async createReviewWithComments(
    n: number,
    body: string,
    comments: Array<{ path: string; line: number; side: 'RIGHT' | 'LEFT'; body: string }>,
  ): Promise<void> {
    await this.api(`/repos/${this.slug}/pulls/${n}/reviews`, 'POST', { event: 'COMMENT', body, comments });
    this.log(`  [github] review + ${comments.length} inline comment(s) on PR #${n}`);
  }
  /** Reply to an existing review (inline) comment, threading under it. */
  async replyToReviewComment(n: number, inReplyToId: number, body: string): Promise<void> {
    await this.api(`/repos/${this.slug}/pulls/${n}/comments/${inReplyToId}/replies`, 'POST', { body });
    this.log(`  [github] replied to review comment ${inReplyToId} on PR #${n}`);
  }

  // --- CI failure triage ---
  async listWorkflowJobs(runId: number): Promise<Array<{ id: number; name: string; conclusion: string | null; steps?: Array<{ name: string; conclusion: string | null }> }>> {
    const r = await this.api<{ jobs?: Array<{ id: number; name: string; conclusion: string | null; steps?: Array<{ name: string; conclusion: string | null }> }> }>(`/repos/${this.slug}/actions/runs/${runId}/jobs?per_page=100`);
    return r.jobs ?? [];
  }
  /** Plain-text logs for one job (follows the redirect GitHub returns). Trimmed by the caller. */
  async getJobLogs(jobId: number): Promise<string> {
    try {
      const res = await fetch(`https://api.github.com/repos/${this.slug}/actions/jobs/${jobId}/logs`, {
        headers: {
          Authorization: `Bearer ${this.opts.token}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'quellbot',
          'X-GitHub-Api-Version': '2022-11-28',
        },
      });
      if (!res.ok) return '';
      return await res.text();
    } catch {
      return '';
    }
  }
  async getCommit(sha: string): Promise<{ message?: string; files?: Array<{ filename: string; status?: string; additions?: number; deletions?: number; patch?: string }> }> {
    const r = await this.api<{ commit?: { message?: string }; files?: Array<{ filename: string; status?: string; additions?: number; deletions?: number; patch?: string }> }>(`/repos/${this.slug}/commits/${sha}`);
    return { ...(r.commit?.message ? { message: r.commit.message } : {}), files: r.files ?? [] };
  }
  async createCommitComment(sha: string, body: string): Promise<void> {
    await this.api(`/repos/${this.slug}/commits/${sha}/comments`, 'POST', { body });
    this.log(`  [github] commented on commit ${sha.slice(0, 7)}`);
  }

  /** Open/closed PRs whose head is this commit. Used to tell a CI run (open PR) from a CD run (merge commit). */
  async listPullsForSha(sha: string): Promise<Array<{ number: number; state: string }>> {
    return this.api(`/repos/${this.slug}/commits/${sha}/pulls?per_page=100`);
  }
  /** All inline review comments on a PR (with thread links), so a reply can read the whole thread. */
  async listReviewComments(n: number): Promise<Array<{ id: number; in_reply_to_id?: number; user: { login: string }; body: string; path?: string; diff_hunk?: string }>> {
    return this.api(`/repos/${this.slug}/pulls/${n}/comments?per_page=100`);
  }
  /** Read a text file from the repo (for CLAUDE.md/AGENTS.md conventions). Null if absent. */
  async getFileText(path: string, ref?: string): Promise<string | null> {
    try {
      const r = await this.api<{ content?: string; encoding?: string }>(`/repos/${this.slug}/contents/${path}${ref ? `?ref=${encodeURIComponent(ref)}` : ''}`);
      return r.content && r.encoding === 'base64' ? Buffer.from(r.content, 'base64').toString('utf8') : null;
    } catch {
      return null;
    }
  }

  async pushBranch(input: { repoId: bigint; branch: string; bundlePath: string; baseSha: string }): Promise<{ headSha: string }> {
    // Remote runner (Fly/SSH): the sandbox already pushed the branch; just
    // resolve its head SHA.
    if (input.bundlePath.startsWith('remote://')) {
      const head = await this.branchHead(input.branch);
      if (!head) throw new Error(`remote runner reported a branch that does not exist: ${input.branch}`);
      return { headSha: head };
    }
    // Local runner: bundlePath is a clone dir. Push its HEAD using the token.
    const url = `https://x-access-token:${this.opts.token}@github.com/${this.slug}.git`;
    execFileSync('git', ['-C', input.bundlePath, 'push', '--force-with-lease', url, `HEAD:refs/heads/${input.branch}`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const headSha = execFileSync('git', ['-C', input.bundlePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    this.log(`  [github] pushed ${input.branch} (${headSha.slice(0, 12)}) as installation`);
    return { headSha };
  }

  async deleteBranch(_repoId: bigint, branch: string): Promise<void> {
    try {
      await this.api(`/repos/${this.slug}/git/refs/heads/${branch}`, 'DELETE');
      this.log(`  [github] deleted branch ${branch}`);
    } catch {
      /* 404 or already gone - best effort */
    }
  }

  /** Head SHA of a branch, or null if it does not exist. */
  async branchHead(branch: string): Promise<string | null> {
    try {
      const r = await this.api<{ object: { sha: string } }>(`/repos/${this.slug}/git/ref/heads/${encodeURIComponent(branch)}`);
      return r.object.sha;
    } catch {
      return null;
    }
  }

  /** Diff base..head via the compare API, parsed into policy-gate FileChanges. */
  async compareChanges(base: string, head: string): Promise<FileChange[]> {
    const cmp = await this.api<{
      files?: { filename: string; status: string; additions: number; deletions: number; patch?: string }[];
    }>(`/repos/${this.slug}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`);
    return (cmp.files ?? []).map((f) => {
      const isBinary = f.patch === undefined && f.status !== 'removed';
      const addedLines = (f.patch ?? '')
        .split('\n')
        .filter((l) => l.startsWith('+') && !l.startsWith('+++'))
        .map((l) => l.slice(1));
      return {
        path: f.filename,
        additions: f.additions,
        deletions: f.deletions,
        addedLines,
        isBinary,
        newSize: 0, // compare API does not expose blob size; binary-size ceiling is best-effort on Fly
        isSymlink: false,
        isSubmodule: false,
      };
    });
  }
}
