/**
 * Billing plans and what they unlock.
 *
 * The shape follows from two things. The economics: a user brings their own
 * model credential AND their own Fly account, so quellbot's marginal cost per
 * run is effectively zero, there is nothing to meter, and runs are never
 * rationed. And the philosophy: SIMPLICITY. One account, one person managing
 * everything, whether the repositories are personal or belong to a GitHub
 * organization. There is no team tier, no per-seat pricing, no org gating, no
 * seat counting. Ever.
 *
 * So there are exactly two entitlement states:
 *  - free: public repositories, everything included, forever.
 *  - pro:  private repositories too, personal and organization alike.
 *
 * Monthly and yearly Pro are the SAME entitlement bought on different billing
 * periods, not different plans; the period is bookkeeping, never a gate.
 */
import type { DodoSubscriptionStatus } from '../shared/dodo.ts';

export type PlanId = 'free' | 'pro';

/** The billing periods Pro can be bought on. Identical entitlement. */
export type BillingPeriod = 'monthly' | 'yearly';

export function isBillingPeriod(v: unknown): v is BillingPeriod {
  return v === 'monthly' || v === 'yearly';
}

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

/**
 * Whether Dodo can still take money for this subscription.
 *
 * This is the question deleting an account has to ask, and it is NOT the same
 * as `statusEntitlesPro`: `cancelled` still serves Pro to the end of the paid
 * period but will never be charged again, so cancelling it a second time is a
 * no-op at best. `failed` and `expired` are terminal for the same reason.
 * `pending` counts because a checkout still in flight can complete and charge
 * after the account is gone.
 */
export function subscriptionIsBillable(status: string | undefined): boolean {
  return status === 'active' || status === 'on_hold' || status === 'pending';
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
 * and only a private repo on an unentitled account is refused. Whether the
 * repo belongs to a person or an organization never enters into it.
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
