/**
 * Webhook verification + event routing helpers (contracts/github-webhooks.md).
 * Framework-free so it can be unit-tested and reused by any HTTP layer. The
 * Hono handler (server/main.ts) is a thin wrapper: read raw body -> verify ->
 * route -> 202 fast, real work enqueued.
 */
import { verifyWebhookSignature } from '../shared/crypto.ts';
import { detectSlugTrigger } from '../domain/slug.ts';
import type { TriggerSource } from '../domain/types.ts';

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

export interface RoutedTrigger {
  source: TriggerSource;
  guidance: string | null;
}

/**
 * Decide whether a parsed webhook payload is a trigger, and of what kind.
 * Returns null for events/actions we ignore. `triggerLabel`, `slugs`, and
 * `command` come from resolved config; here we only pattern-match.
 */
export function routeIssueEvent(
  event: string,
  payload: {
    action?: string;
    label?: { name?: string };
    issue?: { title?: string; body?: string | null; state?: string; pull_request?: unknown };
    comment?: { body?: string };
  },
  cfg: { triggerLabel: string; slugs: readonly string[]; command: string },
): RoutedTrigger | null {
  if (event === 'issues' && payload.action === 'labeled') {
    if (payload.label?.name === cfg.triggerLabel && payload.issue && !payload.issue.pull_request) {
      return { source: 'label', guidance: null };
    }
    return null;
  }
  if (event === 'issues' && payload.action === 'opened' && payload.issue && !payload.issue.pull_request) {
    const match = detectSlugTrigger(payload.issue.title ?? '', payload.issue.body ?? '', cfg.slugs);
    return match ? { source: 'slug_pattern', guidance: null } : null;
  }
  if (event === 'issue_comment' && payload.action === 'created' && payload.comment?.body && payload.issue && !payload.issue.pull_request) {
    const body = payload.comment.body.trimStart();
    if (body === cfg.command || body.startsWith(cfg.command + ' ') || body.startsWith(cfg.command + '\n')) {
      const guidance = body.slice(cfg.command.length).trim();
      return { source: 'command', guidance: guidance.length > 0 ? guidance : null };
    }
    return null;
  }
  return null;
}
