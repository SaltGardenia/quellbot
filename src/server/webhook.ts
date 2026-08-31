/**
 * Webhook verification + event routing helpers (contracts/github-webhooks.md).
 * Framework-free so it can be unit-tested and reused by any HTTP layer. The
 * Hono handler (server/main.ts) is a thin wrapper: read raw body -> verify ->
 * route -> 202 fast, real work enqueued.
 */
import { verifyWebhookSignature } from '../shared/crypto.ts';
import { detectSlugTrigger } from '../domain/slug.ts';
import type { PrState, TriggerSource } from '../domain/types.ts';

export interface WebhookHeaders {
  signature256: string | undefined;
  event: string | undefined;
  deliveryGuid: string | undefined;
}

export type WebhookVerification =
  | { ok: true }
  | { ok: false; status: 401; reason: 'bad_signature' | 'missing_delivery' };

/** Verify signature and presence of a delivery id before any parsing. */
export function verifyWebhook(secret: string, rawBody: string, headers: WebhookHeaders): WebhookVerification {
  if (!headers.deliveryGuid) return { ok: false, status: 401, reason: 'missing_delivery' };
  if (!verifyWebhookSignature(secret, rawBody, headers.signature256)) {
    return { ok: false, status: 401, reason: 'bad_signature' };
  }
  return { ok: true };
}

/**
 * What a `pull_request` delivery says became of the pull request, or null when
 * it says nothing about that.
 *
 * Not a trigger and deliberately not part of routeIssueEvent: nothing starts
 * here, a fact is recorded. GitHub sends `closed` for a merge and for an
 * abandonment alike, so `merged` is the only thing separating "someone shipped
 * it" from "someone dropped it", and the console shows the difference.
 */
export function routePrOutcome(
  event: string,
  payload: { action?: string; pull_request?: { merged?: boolean } },
): PrState | null {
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
