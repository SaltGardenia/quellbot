/**
 * The parts of a GitHub webhook payload quellbot reads, across every event it
 * handles (issues, issue and review comments, pull requests, workflow runs,
 * releases). Every field is optional: a payload is untrusted input, and each
 * handler checks for what it needs before acting.
 */
export interface WebhookPayload {
  action?: string;
  label?: { name?: string };
  issue?: { number?: number; title?: string; body?: string | null; state?: string; user?: { login?: string }; pull_request?: unknown };
  comment?: {
    body?: string;
    user?: { login?: string; type?: string };
    id?: number;
    in_reply_to_id?: number;
    path?: string;
    diff_hunk?: string;
  };
  sender?: { login?: string };
  repository?: { name?: string; owner?: { login?: string; type?: string }; id?: number; private?: boolean };
  installation?: { id?: number; account?: { login?: string } };
  number?: number;
  workflow_run?: {
    id?: number;
    name?: string;
    conclusion?: string | null;
    head_branch?: string;
    head_sha?: string;
    html_url?: string;
    event?: string;
    pull_requests?: Array<{ number?: number }>;
  };
  release?: {
    tag_name?: string;
    name?: string | null;
    body?: string | null;
    html_url?: string;
    draft?: boolean;
    prerelease?: boolean;
  };
  pull_request?: {
    number?: number;
    additions?: number;
    title?: string;
    body?: string | null;
    draft?: boolean;
    head?: { ref?: string };
    user?: { login?: string; type?: string };
    /** On `closed`, this is the difference between shipped and dropped. */
    merged?: boolean;
  };
  /**
   * On a `synchronize` push, the SHAs before and after the push. A re-review
   * uses them to look at just the new commits (before...after), so it checks
   * what changed rather than re-scanning the whole PR and inventing
   * pre-existing issues.
   */
  before?: string;
  after?: string;
}
