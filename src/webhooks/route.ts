/**
 * Every webhook routing decision, in one place.
 *
 * `routeWebhook` turns a verified, de-duplicated delivery into two things: the
 * body of the 202 GitHub gets back, and the list of work to start. It is pure:
 * it reads the payload and two lookups the caller passes in, and it starts
 * nothing itself. The HTTP route sends the answer and hands the work to the
 * feature handlers.
 */
import { detectSlugTrigger } from '../domain/slug.ts';
import type { PrState, TriggerSource } from '../domain/types.ts';
import type { WebhookPayload } from './payload.ts';

/**
 * What a `pull_request` delivery says became of the pull request, or null when
 * it says nothing about that.
 *
 * Not a trigger and deliberately not part of routeIssueEvent: nothing starts
 * here, a fact is recorded. GitHub sends `closed` for a merge and for an
 * abandonment alike, so `merged` is the only thing separating "someone shipped
 * it" from "someone dropped it", and the console shows the difference.
 */
export function routePrOutcome(event: string, payload: { action?: string; pull_request?: { merged?: boolean } }): PrState | null {
  if (event !== 'pull_request') return null;
  if (payload.action === 'reopened') return 'open';
  if (payload.action !== 'closed') return null;
  return payload.pull_request?.merged ? 'merged' : 'closed';
}

export interface RoutedTrigger {
  source: TriggerSource;
  guidance: string | null;
}

/** The only comment command. See routeIssueEvent for why there is just one. */
const BUILD_COMMAND = '/build';

/**
 * Match a slash command at the start of a comment, returning the trailing text
 * as guidance. Requires a boundary so `/buildings are nice` is prose, not a
 * command, and so a command buried mid-sentence never starts work.
 */
function matchCommand(body: string, command: string): { guidance: string | null } | null {
  if (body !== command && !body.startsWith(command + ' ') && !body.startsWith(command + '\n')) return null;
  const rest = body.slice(command.length).trim();
  return { guidance: rest.length > 0 ? rest : null };
}

/**
 * Decide whether a payload starts work, and who asked.
 *
 * There is exactly ONE way work starts on its own: a configured slug on a NEWLY
 * OPENED issue. The `fix-me` label and the `/fix` command are both gone. A label
 * fires on an action maintainers use for their own triage, so it started runs
 * nobody asked for, and three spellings for one behaviour made quellbot hard to
 * predict.
 *
 * `/build` is not a fourth trigger, it is the human's half of the loop: it
 * approves a plan that is waiting, and on an issue with no plan yet it means
 * "plan this and build it". Because it is always an explicit act by someone
 * with write access, it is never gated by the auto-build setting.
 */
export function routeIssueEvent(
  event: string,
  payload: {
    action?: string;
    label?: { name?: string };
    issue?: { title?: string; body?: string | null; state?: string; pull_request?: unknown };
    comment?: { body?: string };
  },
  cfg: { slugs: readonly string[]; slugTriggerEnabled?: boolean },
): RoutedTrigger | null {
  if (event === 'issues' && payload.action === 'opened' && payload.issue && !payload.issue.pull_request) {
    if (cfg.slugTriggerEnabled === false) return null;
    const match = detectSlugTrigger(payload.issue.title ?? '', payload.issue.body ?? '', cfg.slugs);
    return match ? { source: 'slug_pattern', guidance: null } : null;
  }
  if (event === 'issue_comment' && payload.action === 'created' && payload.comment?.body && payload.issue && !payload.issue.pull_request) {
    const m = matchCommand(payload.comment.body.trimStart(), BUILD_COMMAND);
    return m ? { source: 'command', guidance: m.guidance } : null;
  }
  return null;
}

/** Whether a comment @-mentions the bot by its handle (case-insensitive, whole word). */
export function mentionsBot(botHandle: string, text: string | undefined): boolean {
  return !!text && new RegExp('@' + botHandle + '\\b', 'i').test(text);
}

/** The question `/explain` asks on a pull request's behalf. */
export const EXPLAIN_QUESTION =
  'Explain this pull request for a reviewer seeing it cold: what it changes, why, the riskiest part of the diff, and what to look at first. Be concrete and concise.';

/** One piece of work a delivery starts, with the payload it applies to. */
export type WebhookWork =
  | { kind: 'pr_outcome'; payload: WebhookPayload }
  | {
      kind: 'review';
      payload: WebhookPayload;
      reReview: boolean;
      /** Who asked, for a `/review` command; absent for an automatic review. */
      requestedBy?: string;
    }
  | { kind: 'pr_reply'; payload: WebhookPayload; question?: string }
  | { kind: 'inline_reply'; payload: WebhookPayload }
  | { kind: 'release_notes'; payload: WebhookPayload }
  | { kind: 'ci_triage'; payload: WebhookPayload }
  | { kind: 'issue_labels'; payload: WebhookPayload }
  | { kind: 'build'; payload: WebhookPayload; event: string; source: TriggerSource; guidance: string | null };

export interface WebhookRoute {
  /** The JSON body of the 202 answer. */
  response: Record<string, unknown>;
  /** What to start, in order, after answering. */
  work: WebhookWork[];
}

/** The lookups routing needs from the rest of the server. */
export interface RouteContext {
  /** The bot's @-handle, lowercased. */
  botHandle: string;
  /**
   * The slug triggers in force for a repository. `owner` doubles as the
   * account login here, the way the console stores trigger settings.
   */
  triggers(owner: string, repoFullName: string): { slugs: string[]; slugTriggerEnabled: boolean };
  /** The deployment's default slugs, for a payload that names no repository. */
  defaultSlugs: readonly string[];
}

/**
 * Route a verified, de-duplicated delivery. The order of the checks matters:
 * pull request events first, then releases, inline review comments, commands
 * and mentions on a pull request conversation, CI, and last the issue path.
 */
export function routeWebhook(eventHeader: string | undefined, payload: WebhookPayload, ctx: RouteContext): WebhookRoute {
  const event = eventHeader ?? '';
  const action = payload.action ?? '';

  // Pull-request review path (separate from the issue -> build path).
  if (event === 'pull_request') {
    // Keep the run ledger's record of what became of OUR pull request current,
    // whatever else this delivery does or does not earn. Ahead of the draft
    // guard on purpose: a draft that is closed is just as finished as any
    // other, and the console must stop asking someone to review it. Which
    // actions say anything is routePrOutcome's call, not a second copy of the
    // rule here.
    const work: WebhookWork[] = [{ kind: 'pr_outcome', payload }];
    // Stay quiet on drafts: the author has not asked for eyes yet. The full
    // review lands the moment the PR is marked ready_for_review.
    if (payload.pull_request?.draft && action !== 'ready_for_review') {
      return { response: { status: 'ignored_draft' }, work };
    }
    if (action === 'opened' || action === 'reopened' || action === 'ready_for_review') {
      return { response: { status: 'accepted_for_review' }, work: [...work, { kind: 'review', payload, reReview: false }] };
    }
    if (action === 'synchronize') {
      // New commits pushed to the PR: re-review, updating the same summary in place.
      return { response: { status: 'accepted_for_rereview' }, work: [...work, { kind: 'review', payload, reReview: true }] };
    }
    return { response: { status: 'ignored', event: 'pull_request', action }, work };
  }

  // Release published: draft categorized release notes as an advisory commit
  // comment on the tag. Never edits the release itself.
  if (event === 'release') {
    if (action === 'published' && payload.release?.tag_name && !payload.release.draft) {
      return { response: { status: 'accepted_release' }, work: [{ kind: 'release_notes', payload }] };
    }
    return { response: { status: 'ignored', event: 'release', action: payload.action }, work: [] };
  }

  // Inline review-comment replies: only when quellbot is @-mentioned.
  if (event === 'pull_request_review_comment') {
    if (action === 'created' && mentionsBot(ctx.botHandle, payload.comment?.body)) {
      return { response: { status: 'accepted_review_comment' }, work: [{ kind: 'inline_reply', payload }] };
    }
    return { response: { status: 'ignored', event: 'pull_request_review_comment' }, work: [] };
  }

  // Slash commands on a PR conversation: /review re-runs the inline review on
  // demand; /explain walks through what the PR changes and why. Human-invoked,
  // advisory, and bot comments are ignored so commands cannot loop.
  if (event === 'issue_comment' && action === 'created' && payload.issue?.pull_request && payload.comment?.user?.type !== 'Bot') {
    const cmd = (payload.comment?.body ?? '').trim().split(/\s/)[0]?.toLowerCase();
    if (cmd === '/review' && payload.issue.number != null) {
      const asPr: WebhookPayload = { ...payload, pull_request: { number: payload.issue.number } };
      return {
        response: { status: 'accepted_command_review' },
        work: [{ kind: 'review', payload: asPr, reReview: true, requestedBy: payload.comment?.user?.login ?? '' }],
      };
    }
    if (cmd === '/explain') {
      return { response: { status: 'accepted_command_explain' }, work: [{ kind: 'pr_reply', payload, question: EXPLAIN_QUESTION }] };
    }
  }

  // A PR conversation comment that @-mentions quellbot: reply (not the /build path).
  if (
    event === 'issue_comment' &&
    action === 'created' &&
    payload.issue?.pull_request &&
    mentionsBot(ctx.botHandle, payload.comment?.body)
  ) {
    return { response: { status: 'accepted_pr_comment' }, work: [{ kind: 'pr_reply', payload }] };
  }

  // CI failure triage: a GitHub Actions workflow finished failing.
  if (event === 'workflow_run') {
    if (action === 'completed' && payload.workflow_run?.conclusion === 'failure') {
      return { response: { status: 'accepted_ci' }, work: [{ kind: 'ci_triage', payload }] };
    }
    return { response: { status: 'ignored', event: 'workflow_run', action: payload.action }, work: [] };
  }

  // Per-repo trigger overrides (set in the console) win over the defaults.
  const owner = payload.repository?.owner?.login;
  const name = payload.repository?.name;
  const triggers = owner && name ? ctx.triggers(owner, `${owner}/${name}`) : { slugs: [...ctx.defaultSlugs], slugTriggerEnabled: true };

  // Triage labels on a newly opened issue. Independent of whether the issue
  // also triggers a run: most issues are not work for quellbot, and labelling
  // them is still useful.
  const work: WebhookWork[] = [];
  if (event === 'issues' && payload.action === 'opened' && payload.issue && !payload.issue.pull_request) {
    work.push({ kind: 'issue_labels', payload });
  }

  const routed = routeIssueEvent(event, payload, triggers);
  if (!routed) return { response: { status: 'ignored', event: eventHeader }, work };
  work.push({ kind: 'build', payload, event, source: routed.source, guidance: routed.guidance });
  return { response: { status: 'accepted_for_processing', source: routed.source }, work };
}
