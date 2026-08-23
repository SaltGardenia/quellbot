/**
 * Billing plans and what they unlock.
 *
 * The shape follows from the economics: a user brings their own model
 * credential AND their own Fly account, so quellbot's marginal cost per run is
 * effectively zero. There is nothing to meter, so runs are never rationed.
 * Public repositories are free forever, which lets a team try quellbot on real
 * work before paying, and Pro unlocks private repositories.
 */
import type { DodoSubscriptionStatus } from '../shared/dodo.ts';

export type PlanId = 'free' | 'pro';

/**
 * Whether a subscription in this state should still be serving Pro.
 *
 * `on_hold` and `cancelled` deliberately count as entitled:
 *  - `on_hold` is the dunning window after a failed renewal. Dodo retries for
 *    up to 30 days and the customer can fix their card in the portal, so
 *    cutting access off on the first failed charge punishes someone whose card
 *    expired and makes them less likely to recover, not more.
 *  - `cancelled` means "will not renew". They have already paid for the current
 *    period and Dodo moves the subscription to `expired` when it actually ends,
 *    so `expired` is the state that revokes, not this one.
 *
 * `pending` is NOT entitled: creation is still in flight and nothing has been
 * charged. `failed` and `expired` are terminal.
 */
export function statusEntitlesPro(status: string | undefined): boolean {
  return status === 'active' || status === 'on_hold' || status === 'cancelled';
}

export function planForStatus(status: string | undefined): PlanId {
  return statusEntitlesPro(status) ? 'pro' : 'free';
}

export type GateReason = 'private_repo_needs_plan';

export interface GateInput {
  /** False when no Dodo config is present (local dev, CI): nothing is gated. */
  billingEnabled: boolean;
  repoIsPrivate: boolean;
  subscriptionStatus: string | undefined;
  /** The deployment's own operators, who are not customers of themselves. */
  isAdmin: boolean;
}

export type GateResult = { allowed: true } | { allowed: false; reason: GateReason };

const ALLOW: GateResult = { allowed: true };

/**
 * Whether quellbot may spend work on this repo.
 *
 * Order matters. Billing being switched off wins over everything, so an
 * instance with no billing configured never gates; then public repos, which
 * are free for everyone including accounts that have never paid; then admins;
 * and only a private repo on an unentitled account is refused.
 */
export function checkPlanGate(input: GateInput): GateResult {
  if (!input.billingEnabled) return ALLOW;
  if (!input.repoIsPrivate) return ALLOW;
  if (input.isAdmin) return ALLOW;
  return statusEntitlesPro(input.subscriptionStatus) ? ALLOW : { allowed: false, reason: 'private_repo_needs_plan' };
}

/** How a refusal reads in the console activity feed. */
export function gateReasonLabel(reason: GateReason): string {
  return reason === 'private_repo_needs_plan'
    ? 'Skipped: this repository is private and the account has no active plan.'
    : 'Skipped.';
}

/** Subscription states that should show the user something is wrong. */
export function planNeedsAttention(status: string | undefined): boolean {
  return status === 'on_hold' || status === 'failed';
}

export type { DodoSubscriptionStatus };
