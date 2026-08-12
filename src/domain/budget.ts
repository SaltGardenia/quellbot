/**
 * Budget math for the model gateway (R14, Constitution V). Kept pure so the
 * ceiling logic is exhaustively testable; the atomic persistence of the debit
 * lives in the GatewayTokenStore adapter (a single UPDATE, no read-then-write).
 */

export interface BudgetState {
  budgetCents: number;
  spentCents: number;
  revoked: boolean;
}

export type DebitResult =
  | { ok: true; spentCents: number }
  | { ok: false; reason: 'budget' | 'revoked' };

/**
 * Apply a cost against a budget. This is the reference semantics the store's
 * atomic UPDATE must match: reject if revoked, or if the new total would
 * exceed the ceiling (the debit is all-or-nothing).
 */
export function applyDebit(state: BudgetState, costCents: number): DebitResult {
  if (state.revoked) return { ok: false, reason: 'revoked' };
  const next = state.spentCents + costCents;
  if (next > state.budgetCents) return { ok: false, reason: 'budget' };
  return { ok: true, spentCents: next };
}

/**
 * Worst-case pre-check (gateway step 2): reject an incoming request outright
 * if even its maximum possible cost would blow well past the remaining
 * budget, so a single huge request cannot overshoot the ceiling.
 */
export function exceedsWorstCase(
  state: BudgetState,
  worstCaseCents: number,
  factor = 2,
): boolean {
  const remaining = Math.max(0, state.budgetCents - state.spentCents);
  return worstCaseCents > remaining * factor;
}
