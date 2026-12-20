/**
 * Model cost accounting. An in-code price table converts token usage to
 * integer cents. For a subscription token the cost is notional (the
 * subscription covers it) but still counted, so budget ceilings and abuse
 * controls have one unit.
 */
import type { TokenUsage } from '../domain/types.ts';
import { CLAUDE_PRICES, TIER_MODELS, type ModelPrice } from '../lanes/model-catalog.ts';

const TIER_ALIASES: Readonly<Record<string, string>> = TIER_MODELS;

/** Resolve a tier alias or a concrete model id to a concrete model id. */
export function resolveModel(tierOrId: string): string {
  return TIER_ALIASES[tierOrId] ?? tierOrId;
}

/** The price entry for a tier or model id. A dated id (`-20251001`) is priced as its undated model. */
function priceEntry(model: string): ModelPrice | undefined {
  const id = resolveModel(model).replace(/-\d{8}$/, '');
  return Object.hasOwn(CLAUDE_PRICES, id) ? CLAUDE_PRICES[id] : undefined;
}

/** Look up a price, throwing on an unknown model so cost is never silently 0. */
export function priceFor(model: string): ModelPrice {
  const price = priceEntry(model);
  if (!price) throw new Error(`No price table entry for model '${model}'`);
  return price;
}

/** Whether we can price a model; an unpriced model's activity is recorded at zero. */
export function isPriced(model: string): boolean {
  return priceEntry(model) !== undefined;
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

/**
 * Compute the integer-cent cost of one usage record, rounded up (never free).
 *
 * A model with a long-prompt rate is priced by the prompt of each request, but
 * a usage record adds up a whole run. The higher rate is used once the run's
 * prompt tokens pass the threshold, so this estimate can be high, never low.
 */
export function computeCostCents(usage: TokenUsage, model: string): number {
  const base = priceFor(model);
  const cacheRead = usage.cacheReadTokens ?? 0;
  const cacheWrite = usage.cacheWriteTokens ?? 0;
  const long = base.longPrompt;
  const p = long && usage.inputTokens + cacheRead + cacheWrite > long.overTokens ? long.price : base;
  const micros =
    usage.inputTokens * p.inputPerMTokCents +
    usage.outputTokens * p.outputPerMTokCents +
    cacheRead * p.cacheReadPerMTokCents +
    cacheWrite * p.cacheWritePerMTokCents;
  return Math.ceil(micros / 1_000_000);
}
