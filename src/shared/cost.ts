/**
 * Model cost accounting (R20). A versioned in-code price table converts token
 * usage to integer cents. For subscription OAuth tokens the cost is "notional"
 * (subscription-covered) but still metered so budget ceilings and abuse
 * controls have a common unit (D6/D8).
 */
import type { TokenUsage } from '../domain/types.ts';
import { TIER_MODELS } from './model-catalog.ts';

/** Price per million tokens, in whole US cents. Update deliberately. */
export interface ModelPrice {
  inputPerMTokCents: number;
  outputPerMTokCents: number;
  cacheReadPerMTokCents: number;
  cacheWritePerMTokCents: number;
}

/** Versioned so drift is a visible, reviewable change (CI freshness check). */
export const PRICE_TABLE_VERSION = '2026-08-01';

/**
 * Canonical model ids map to prices. Aliases ('sonnet' -> a concrete id) are
 * resolved by {@link resolveModel} so config can stay tier-based.
 */
const PRICES: Record<string, ModelPrice> = {
  [TIER_MODELS.sonnet]: {
    inputPerMTokCents: 300,
    outputPerMTokCents: 1500,
    cacheReadPerMTokCents: 30,
    cacheWritePerMTokCents: 375,
  },
  [TIER_MODELS.opus]: {
    inputPerMTokCents: 1500,
    outputPerMTokCents: 7500,
    cacheReadPerMTokCents: 150,
    cacheWritePerMTokCents: 1875,
  },
};

const TIER_ALIASES: Readonly<Record<string, string>> = TIER_MODELS;

/** Resolve a tier alias or a concrete model id to a concrete model id. */
export function resolveModel(tierOrId: string): string {
  return TIER_ALIASES[tierOrId] ?? tierOrId;
}

/** Look up a price, throwing on an unknown model so cost is never silently 0. */
export function priceFor(model: string): ModelPrice {
  const price = PRICES[resolveModel(model)];
  if (!price) throw new Error(`No price table entry for model '${model}'`);
  return price;
}

/** Whether we can price a model (used by the gateway model allowlist). */
export function isPriced(model: string): boolean {
  return resolveModel(model) in PRICES;
}

/**
 * Rough Fly Machines cost of one ephemeral sandbox run: a shared-cpu-1x with
 * ~2GB RAM, billed per second only while running. This is an estimate for
 * visibility ("what did the infra cost"), not a bill. A deployment that does
 * not want infra cost shown can zero the rate via FLY_MACHINE_USD_PER_SEC.
 */
export const FLY_USD_PER_SEC_DEFAULT = 0.0000027;

/** Estimated Fly infra cost in USD for a run of `durationSec` seconds. */
export function flyRunCostUsd(durationSec: number, ratePerSec = FLY_USD_PER_SEC_DEFAULT): number {
  if (!(durationSec > 0) || !(ratePerSec > 0)) return 0;
  return durationSec * ratePerSec;
}

/**
 * Whether a run should be refused because the account is at/over its monthly
 * cap. Flat (subscription/OAuth) accounts are `subsidized` and never gated -
 * their cost is prepaid. Only metered API-key spend counts against the cap. A
 * cap of 0 (or negative) means "no cap". Pure, so the budget rule is testable.
 */
export function overCap(subsidized: boolean, monthlyCapCents: number, spendCents: number): boolean {
  if (subsidized) return false;
  if (!(monthlyCapCents > 0)) return false;
  return spendCents >= monthlyCapCents;
}

/** Compute the integer-cent cost of one usage record, rounded up (never free). */
export function computeCostCents(usage: TokenUsage, model: string): number {
  const p = priceFor(model);
  const micros =
    usage.inputTokens * p.inputPerMTokCents +
    usage.outputTokens * p.outputPerMTokCents +
    (usage.cacheReadTokens ?? 0) * p.cacheReadPerMTokCents +
    (usage.cacheWriteTokens ?? 0) * p.cacheWritePerMTokCents;
  return Math.ceil(micros / 1_000_000);
}
