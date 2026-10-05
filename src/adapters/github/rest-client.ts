/**
 * A GitHubClient that talks to the REST API with a per-run installation token
 * (minted by app-auth). This is the real App write path: reads, reactions,
 * comments, commits and PRs are all attributed to the installation
 * (quellbot[bot]). A fix reaches a branch only through here: the runner hands
 * its files back, this client writes them as a commit no branch points at,
 * and the branch moves to it only after the policy gate has passed it.
 */
import { parse as parseYaml } from 'yaml';
import type {
  CheckRun,
  CommitFile,
  Comparison,
  FileChange,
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
  StagedFile,
  WorkflowJob,
} from '../../ports/index.ts';
import { renderProgressComment } from '../../orchestrator/render.ts';
import { ConfigError } from '../../shared/errors.ts';
import { logger } from '../../shared/log.ts';

export interface RestClientOptions {
  owner: string;
  repo: string;
  token: string; // installation access token
  log?: (msg: string) => void;
}

export class RestGitHubClient implements RepoGitHub {
  private readonly opts: RestClientOptions;
  private readonly slug: string;
  private readonly log: (msg: string) => void;

  constructor(opts: RestClientOptions) {
    this.opts = opts;
    this.slug = `${opts.owner}/${opts.repo}`;
    this.log = opts.log ?? logger('github').info;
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
    // .github/quellbot.yml is optional: absent (404) or unreadable means defaults.
    let raw: string;
    try {
      const res = await this.api<{ content: string; encoding: string }>(
        `/repos/${this.slug}/contents/.github/quellbot.yml?ref=${encodeURIComponent(ref)}`,
      );
      raw = Buffer.from(res.content, res.encoding === 'base64' ? 'base64' : 'utf8').toString('utf8');
    } catch {
      return null;
    }
    return parseConfigYaml(raw);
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

  async openPullRequest(input: {
    repoId: bigint;
    baseBranch: string;
    headBranch: string;
    title: string;
    body: string;
  }): Promise<{ number: number; url: string }> {
    const pr = await this.api<{ number: number; html_url: string }>(`/repos/${this.slug}/pulls`, 'POST', {
      title: input.title,
      body: input.body,
      head: input.headBranch,
      base: input.baseBranch,
    });
    this.log(`opened PR #${pr.number}: ${pr.html_url}`);
    return { number: pr.number, url: pr.html_url };
  }

  // --- pull-request review ---
  async getPullRequest(n: number): Promise<PullRequestInfo> {
    return this.api(`/repos/${this.slug}/pulls/${n}`);
  }
  async listPullFiles(n: number): Promise<PullFile[]> {
    // Paginate: GitHub returns 100 files per page, up to 3000 for this endpoint.
    // Without this a PR of >100 files would be reviewed only in part.
    const all: PullFile[] = [];
    for (let page = 1; page <= 30; page++) {
      const batch = await this.api<PullFile[]>(`/repos/${this.slug}/pulls/${n}/files?per_page=100&page=${page}`);
      all.push(...batch);
      if (batch.length < 100) break;
    }
    return all;
  }
  /** Check runs on a commit (CI status). Used to fold failing checks into a review. */
  async listCheckRuns(ref: string): Promise<CheckRun[]> {
    const r = await this.api<{ check_runs?: CheckRun[] }>(`/repos/${this.slug}/commits/${ref}/check-runs?per_page=100`);
    return r.check_runs ?? [];
  }
  async createReview(n: number, body: string, event: 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES' = 'COMMENT'): Promise<void> {
    await this.api(`/repos/${this.slug}/pulls/${n}/reviews`, 'POST', { event, body });
    this.log(`posted review on PR #${n}`);
  }
  async createIssueComment(n: number, body: string): Promise<void> {
    await this.api(`/repos/${this.slug}/issues/${n}/comments`, 'POST', { body });
    this.log(`commented on #${n}`);
  }

  /** Post an issue/PR comment and return its id (for later in-place edits). */
  async postIssueComment(n: number, body: string): Promise<number> {
    const c = await this.api<{ id: number }>(`/repos/${this.slug}/issues/${n}/comments`, 'POST', { body });
    return c.id;
  }
  async editIssueComment(commentId: number, body: string): Promise<void> {
    await this.api(`/repos/${this.slug}/issues/comments/${commentId}`, 'PATCH', { body });
  }
  async listIssueComments(n: number): Promise<IssueComment[]> {
    return this.api(`/repos/${this.slug}/issues/${n}/comments?per_page=100`);
  }

  /**
   * Add labels to an issue. Additive: GitHub's POST leaves existing labels
   * alone, which is what triage needs. Never removes a maintainer's own label.
   */
  async addLabels(n: number, labels: string[]): Promise<void> {
    if (!labels.length) return;
    await this.api(`/repos/${this.slug}/issues/${n}/labels`, 'POST', { labels });
    this.log(`labelled #${n}: ${labels.join(', ')}`);
  }

  /** The label names that already exist in this repository. */
  async listRepoLabels(): Promise<string[]> {
    const ls = await this.api<Array<{ name: string }>>(`/repos/${this.slug}/labels?per_page=100`);
    return ls.map((l) => l.name);
  }

  /**
   * Create a label if it is missing. Swallows the 422 that means "already
   * there": two issues opening at once both try, and losing that race is not
   * an error worth surfacing.
   */
  async ensureLabel(name: string, color: string, description: string): Promise<void> {
    await this.api(`/repos/${this.slug}/labels`, 'POST', { name, color, description }).catch(() => {});
  }
  /** A review with a summary body plus inline comments anchored to diff lines. */
  async createReviewWithComments(n: number, body: string, comments: InlineComment[], event: ReviewEvent = 'COMMENT'): Promise<void> {
    // GitHub rejects the whole review if any comment's line does not sit on the
    // diff, so a multi-line anchor is best-effort: keep start_line only when it
    // is strictly above `line` (a valid range), otherwise fall back to single-line.
    const clean = comments.map((c) => {
      if (c.start_line != null && c.start_line < c.line) {
        return { ...c, start_line: c.start_line, start_side: c.start_side ?? c.side };
      }
      const { start_line: _s, start_side: _ss, ...single } = c;
      return single;
    });
    await this.api(`/repos/${this.slug}/pulls/${n}/reviews`, 'POST', { event, body, comments: clean });
    this.log(`${event} review + ${clean.length} inline comment(s) on PR #${n}`);
  }
  /** Reply to an existing review (inline) comment, threading under it. */
  async replyToReviewComment(n: number, inReplyToId: number, body: string): Promise<void> {
    await this.api(`/repos/${this.slug}/pulls/${n}/comments/${inReplyToId}/replies`, 'POST', { body });
    this.log(`replied to review comment ${inReplyToId} on PR #${n}`);
  }

  // --- CI failure triage ---
  async listWorkflowJobs(runId: number): Promise<WorkflowJob[]> {
    const r = await this.api<{ jobs?: WorkflowJob[] }>(`/repos/${this.slug}/actions/runs/${runId}/jobs?per_page=100`);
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
  async getCommit(sha: string): Promise<{ message?: string; files?: CommitFile[] }> {
    const r = await this.api<{ commit?: { message?: string }; files?: CommitFile[] }>(`/repos/${this.slug}/commits/${sha}`);
    return { ...(r.commit?.message ? { message: r.commit.message } : {}), files: r.files ?? [] };
  }
  async createCommitComment(sha: string, body: string): Promise<void> {
    await this.api(`/repos/${this.slug}/commits/${sha}/comments`, 'POST', { body });
    this.log(`commented on commit ${sha.slice(0, 7)}`);
  }

  /** Open/closed PRs whose head is this commit. Used to tell a CI run (open PR) from a CD run (merge commit). */
  async listPullsForSha(sha: string): Promise<Array<{ number: number; state: string }>> {
    return this.api(`/repos/${this.slug}/commits/${sha}/pulls?per_page=100`);
  }

  /** The most recent releases (newest first). Used to find the previous tag when drafting notes. */
  async listReleases(limit = 10): Promise<Array<{ tag_name: string; draft: boolean; prerelease: boolean }>> {
    return this.api(`/repos/${this.slug}/releases?per_page=${limit}`);
  }

  /**
   * Compare base...head (compare API): how head relates to base, their merge
   * base, and the files changed since it, the same shape as listPullFiles.
   * A re-review uses it to tell a plain push from a rebase.
   */
  async compare(base: string, head: string): Promise<Comparison> {
    const r = await this.api<{
      status?: string;
      merge_base_commit?: { sha?: string };
      files?: Array<{ filename: string; additions?: number; deletions?: number; status?: string; patch?: string }>;
    }>(`/repos/${this.slug}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`);
    const status = r.status === 'ahead' || r.status === 'behind' || r.status === 'identical' ? r.status : 'diverged';
    return {
      status,
      mergeBase: r.merge_base_commit?.sha ?? '',
      files: (r.files ?? []).map((f) => ({
        filename: f.filename,
        additions: f.additions ?? 0,
        deletions: f.deletions ?? 0,
        status: f.status ?? 'modified',
        ...(f.patch ? { patch: f.patch } : {}),
      })),
    };
  }
  /** Commit subjects between two refs (base..head), oldest first. For release-note drafting. */
  async listCommitsBetween(base: string, head: string): Promise<Array<{ sha: string; message: string; author: string }>> {
    const r = await this.api<{ commits?: Array<{ sha: string; commit: { message: string }; author?: { login?: string } | null }> }>(
      `/repos/${this.slug}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}?per_page=250`,
    );
    return (r.commits ?? []).map((c) => ({ sha: c.sha, message: c.commit.message.split('\n')[0] ?? '', author: c.author?.login ?? '' }));
  }
  /** All inline review comments on a PR (with thread links), so a reply can read the whole thread. */
  async listReviewComments(n: number): Promise<ReviewComment[]> {
    return this.api(`/repos/${this.slug}/pulls/${n}/comments?per_page=100`);
  }

  /** GraphQL call (review threads live only in v4). */
  private async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const res = await fetch('https://api.github.com/graphql', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.opts.token}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'quellbot',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ query, variables }),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`GitHub GraphQL -> ${res.status}: ${text.slice(0, 300)}`);
    const json = JSON.parse(text) as { data?: T; errors?: Array<{ message: string }> };
    if (json.errors?.length) throw new Error(`GitHub GraphQL: ${json.errors.map((e) => e.message).join('; ')}`);
    return json.data as T;
  }

  /** Unresolved review threads on a PR, with each thread's first comment (author + text + anchor). */
  async listReviewThreads(n: number): Promise<ReviewThread[]> {
    const q = `query($owner:String!,$repo:String!,$pr:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$pr){reviewThreads(first:100){nodes{id isResolved isOutdated comments(first:1){nodes{author{login} body path line}}}}}}}`;
    type Node = {
      id: string;
      isResolved: boolean;
      isOutdated: boolean;
      comments: { nodes: Array<{ author: { login: string } | null; body: string; path: string | null; line: number | null }> };
    };
    const d = await this.graphql<{ repository: { pullRequest: { reviewThreads: { nodes: Node[] } } } }>(q, {
      owner: this.opts.owner,
      repo: this.opts.repo,
      pr: n,
    });
    return (d.repository?.pullRequest?.reviewThreads?.nodes ?? []).map((t) => {
      const c = t.comments.nodes[0];
      return {
        id: t.id,
        isResolved: t.isResolved,
        isOutdated: t.isOutdated,
        author: c?.author?.login ?? '',
        body: c?.body ?? '',
        path: c?.path ?? null,
        line: c?.line ?? null,
      };
    });
  }

  /** Mark a review thread resolved. */
  async resolveReviewThread(threadId: string): Promise<void> {
    await this.graphql(`mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{id}}}`, { id: threadId });
  }
  /** Read a text file from the repo (for AGENTS.md/CLAUDE.md conventions). Null if absent. */
  async getFileText(path: string, ref?: string): Promise<string | null> {
    try {
      const r = await this.api<{ content?: string; encoding?: string }>(
        `/repos/${this.slug}/contents/${path}${ref ? `?ref=${encodeURIComponent(ref)}` : ''}`,
      );
      return r.content && r.encoding === 'base64' ? Buffer.from(r.content, 'base64').toString('utf8') : null;
    } catch {
      return null;
    }
  }

  async pushBranch(input: { repoId: bigint; branch: string; bundlePath: string; baseSha: string }): Promise<{ headSha: string }> {
    // The result is a commit the control plane staged and the gate passed;
    // publishing it is pointing the run's branch at it. Force, because a
    // re-run of the same issue replaces the earlier attempt on its branch.
    const sha = /^commit:\/\/([0-9a-f]{40}|[0-9a-f]{64})$/.exec(input.bundlePath)?.[1];
    if (!sha) throw new Error(`expected a staged commit, got ${input.bundlePath}`);
    const ref = `heads/${input.branch}`;
    try {
      await this.api(`/repos/${this.slug}/git/refs`, 'POST', { ref: `refs/${ref}`, sha });
    } catch {
      await this.api(`/repos/${this.slug}/git/refs/${ref}`, 'PATCH', { sha, force: true });
    }
    this.log(`pointed ${input.branch} at ${sha.slice(0, 7)}`);
    return { headSha: sha };
  }

  async stageCommit(input: {
    base: string;
    files: readonly StagedFile[];
    message: string;
  }): Promise<{ sha: string; changes: FileChange[] }> {
    const base = await this.api<{ sha: string; commit: { tree: { sha: string } } }>(
      `/repos/${this.slug}/commits/${encodeURIComponent(input.base)}`,
    );
    // Text goes inline in the tree request; only binary content needs a blob
    // of its own. A typical fix is then three writes: tree, commit, and later
    // the branch.
    const tree = [];
    for (const f of input.files) {
      if (f.deleted) {
        tree.push({ path: f.path, mode: f.mode, type: f.mode === '160000' ? 'commit' : 'blob', sha: null });
        continue;
      }
      const text = utf8Text(f.content);
      if (text !== null) {
        tree.push({ path: f.path, mode: f.mode, type: 'blob', content: text });
      } else {
        const blob = await this.api<{ sha: string }>(`/repos/${this.slug}/git/blobs`, 'POST', {
          content: f.content.toString('base64'),
          encoding: 'base64',
        });
        tree.push({ path: f.path, mode: f.mode, type: 'blob', sha: blob.sha });
      }
    }
    const created = await this.api<{ sha: string }>(`/repos/${this.slug}/git/trees`, 'POST', { base_tree: base.commit.tree.sha, tree });
    const commit = await this.api<{ sha: string }>(`/repos/${this.slug}/git/commits`, 'POST', {
      message: input.message,
      tree: created.sha,
      parents: [base.sha],
    });
    // The gate reads GitHub's own diff of what was written, not the runner's
    // account of it. The compare API does not report sizes, so binary sizes
    // come from the bytes that were staged.
    const sizes = new Map(input.files.flatMap((f) => (f.deleted ? [] : [[f.path, f.content.length] as const])));
    const changes = (await this.compareChanges(base.sha, commit.sha)).map((c) => ({ ...c, newSize: sizes.get(c.path) ?? c.newSize }));
    return { sha: commit.sha, changes };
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

/** The content as text when it is valid UTF-8 with no NUL byte, else null (binary). */
function utf8Text(content: Buffer): string | null {
  if (content.includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(content);
  } catch {
    return null;
  }
}

/**
 * Parse the text of `.github/quellbot.yml`. A file that is there but is not
 * YAML is invalid, not absent: it comes back as a ConfigError, which
 * validation refuses with that first problem, rather than as null, which
 * would quietly run on the defaults the maintainer was trying to change.
 */
export function parseConfigYaml(raw: string): unknown {
  try {
    return parseYaml(raw) as unknown;
  } catch (err) {
    // Only the first line: the rest of a YAML error quotes the file back.
    const first = (err instanceof Error ? err.message : String(err)).split('\n')[0]!.replace(/:\s*$/, '');
    return new ConfigError('$', `the file is not valid YAML (${first})`);
  }
}
