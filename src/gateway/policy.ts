/**
 * Gateway enforcement policy, chosen by the credential's cost model.
 *
 * - API key  -> metered: a hard cents ceiling (overspend is real money).
 * - OAuth    -> subscription: NO dollar ceiling (usage is flat-rate). Only a
 *   runaway guard on model-call count, to stop pathological agent loops from
 *   burning the plan's rate budget on one issue. Cost is still metered, but
 *   only for visibility.
 *
 * Pure and unit-tested; the gateway wires it to the token counters.
 */
export type CostModel = 'metered' | 'subscription';

export type StopReason = 'budget_exceeded' | 'runaway_stopped';

export interface UsageState {
  spentCents: number;
  callCount: number;
  budgetCents: number;
  maxCalls: number;
}

export interface Decision {
  stop: boolean;
  reason?: StopReason;
}

export interface Enforcement {
  /** Cheap gate before forwarding a request. */
  precheck(state: UsageState): Decision;
  /** Gate after a call has been accounted. */
  afterCall(state: UsageState): Decision;
}

/** API key: stop hard at the cents ceiling. */
export const meteredEnforcement: Enforcement = {
  precheck(state) {
    return state.spentCents >= state.budgetCents ? { stop: true, reason: 'budget_exceeded' } : { stop: false };
  },
  afterCall(state) {
    return state.spentCents >= state.budgetCents ? { stop: true, reason: 'budget_exceeded' } : { stop: false };
  },
};

/** Subscription: never stop on cents; only guard against runaway call counts. */
export const subscriptionEnforcement: Enforcement = {
  precheck(state) {
    return state.callCount >= state.maxCalls ? { stop: true, reason: 'runaway_stopped' } : { stop: false };
  },
  afterCall(state) {
    return state.callCount >= state.maxCalls ? { stop: true, reason: 'runaway_stopped' } : { stop: false };
  },
};

export function enforcementFor(costModel: CostModel): Enforcement {
  return costModel === 'metered' ? meteredEnforcement : subscriptionEnforcement;
}
