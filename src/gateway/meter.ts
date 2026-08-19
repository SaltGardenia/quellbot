/**
 * The model gateway's metering core (R14). Pure decision logic over the
 * injected token store; the HTTP passthrough that streams to Anthropic wraps
 * this. Budget is enforced where the money moves: an atomic debit per
 * response, plus a worst-case pre-check that rejects a single request whose
 * maximum cost could overshoot the ceiling.
 */
import type { GatewayTokenStore } from '../ports/index.ts';
import type { TokenUsage } from '../domain/types.ts';
import { sha256 } from '../shared/crypto.ts';
import { computeCostCents, isPriced, priceFor, resolveModel } from '../shared/cost.ts';
import { exceedsWorstCase } from '../domain/budget.ts';

export type PreCheck =
  | { ok: true }
  | { ok: false; status: 401 | 400 | 402; code: string; message: string };

/**
 * Validate an incoming gateway request before forwarding upstream.
 * `allowedModel` is the run's configured model; a request for anything else is
 * rejected (prevents tier escalation from inside the sandbox).
 */
export async function precheckRequest(
  store: GatewayTokenStore,
  input: { token: string; requestedModel: string; allowedModel: string; maxTokens: number; remainingCents: number },
): Promise<PreCheck> {
  if (resolveModel(input.requestedModel) !== resolveModel(input.allowedModel)) {
    return { ok: false, status: 400, code: 'invalid_request_error', message: 'model not permitted for this run' };
  }
  if (!isPriced(input.requestedModel)) {
    return { ok: false, status: 400, code: 'invalid_request_error', message: 'model has no price table entry' };
  }
  // Worst case = all max_tokens billed as output (the most expensive path).
  const worstCase = Math.ceil((input.maxTokens * priceFor(input.requestedModel).outputPerMTokCents) / 1_000_000);
  const state = { budgetCents: input.remainingCents, spentCents: 0, revoked: false };
  if (exceedsWorstCase(state, worstCase)) {
    return { ok: false, status: 402, code: 'quellbot_budget_exceeded', message: 'request could exceed remaining budget' };
  }
  return { ok: true };
}

export type AccountResult =
  | { ok: true; costCents: number; spentCents: number }
  | { ok: false; status: 402; code: 'quellbot_budget_exceeded'; costCents: number };

/**
 * Account for a completed response: compute cost, debit atomically. A failed
 * debit means the ceiling was crossed - the caller marks the run
 * budget_exceeded and revokes the token.
 */
export async function accountUsage(
  store: GatewayTokenStore,
  input: { token: string; usage: TokenUsage; model: string },
): Promise<AccountResult> {
  const costCents = computeCostCents(input.usage, input.model);
  const debit = await store.debit(sha256(input.token), costCents);
  if (debit.ok) return { ok: true, costCents, spentCents: debit.spentCents };
  return { ok: false, status: 402, code: 'quellbot_budget_exceeded', costCents };
}
