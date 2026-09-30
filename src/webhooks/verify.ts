/**
 * Webhook signature verification. Runs on the raw body before anything parses
 * it, so a forged delivery never reaches a handler, a store or GitHub.
 */
import { verifyWebhookSignature } from '../shared/crypto.ts';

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
