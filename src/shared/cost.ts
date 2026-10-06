/**
 * Model cost accounting. An in-code price table converts token usage to
 * integer cents. For a subscription token the cost is notional (the
 * subscription covers it) but still counted, so budget ceilings and abuse
 * controls have one unit.
 */
import type { TokenUsage } from '../domain/types.ts';
import { TIER_MODELS } from '../lanes/model-catalog.ts';

/** Price per million tokens, in whole US cents. Update deliberately. */
export interface ModelPrice {
  inputPerMTokCents: number;
  outputPerMTokCents: number;
  cacheReadPerMTokCents: number;
  cacheWritePerMTokCents: number;
}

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

/** Whether we can price a model; an unpriced model's activity is recorded at zero. */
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

/**
 * The cost of one sandbox run (a build, a review, a reply) in whole cents. The
 * CLI's own reported cost wins (it folds in cache read and write pricing); a
 * token-count estimate is the fallback only when the CLI reported none. Cents
 * round UP, so a budget never under-counts, but a float like 0.12 * 100 =
 * 12.000000000000002 is not pushed into the next cent.
 */
export function reportedCostCents(input: { costUsd?: number | undefined; usage?: TokenUsage | undefined; model: string }): number {
  if (typeof input.costUsd === 'number' && input.costUsd > 0) return Math.ceil(input.costUsd * 100 - 1e-9);
  return input.usage && isPriced(input.model) ? computeCostCents(input.usage, input.model) : 0;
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
