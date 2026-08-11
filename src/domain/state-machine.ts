/**
 * The run state machine (R22). Transitions only ever move rightward toward a
 * terminal state; the allowed-transitions map is the single source of truth,
 * enforced by {@link assertTransition} which every store MUST call.
 */
import { type RunStatus, isTerminal } from './types.ts';
import { InvalidTransitionError } from '../shared/errors.ts';

const TRANSITIONS: Record<RunStatus, readonly RunStatus[]> = {
  queued: ['preparing', 'refused', 'canceled', 'error'],
  preparing: ['running', 'refused', 'canceled', 'error', 'provider_error'],
  running: [
    'policy_check',
    'no_fix',
    'budget_exceeded',
    'timeout',
    'provider_error',
    'canceled',
    'error',
  ],
  policy_check: ['publishing', 'policy_blocked', 'error'],
  publishing: ['pr_opened', 'error', 'provider_error'],
  // terminal states have no outgoing transitions
  pr_opened: [],
  no_fix: [],
  policy_blocked: [],
  budget_exceeded: [],
  timeout: [],
  provider_error: [],
  canceled: [],
  refused: [],
  error: [],
};

/** Whether `to` is a legal next state from `from`. */
export function canTransition(from: RunStatus, to: RunStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

/** Throw {@link InvalidTransitionError} unless the transition is legal. */
export function assertTransition(from: RunStatus, to: RunStatus): void {
  if (!canTransition(from, to)) throw new InvalidTransitionError(from, to);
}

/** All states reachable in one step from `from` (for tooling/tests). */
export function nextStates(from: RunStatus): readonly RunStatus[] {
  return TRANSITIONS[from];
}

export { isTerminal };
