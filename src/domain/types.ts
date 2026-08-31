/**
 * Core domain types for quellbot.
 *
 * These are the vocabulary the whole system speaks. They are deliberately
 * framework-free: nothing here imports HTTP, DB, or SDK code, so the domain
 * logic that depends on them stays pure and testable.
 */

/** The lifecycle of a single fix attempt. Mirrors data-model.md (R22). */
export type RunStatus =
  | 'queued'
  | 'preparing'
  | 'running'
  | 'policy_check'
  | 'publishing'
  | 'pr_opened'
  | 'no_fix'
  | 'policy_blocked'
  | 'budget_exceeded'
  | 'timeout'
  | 'provider_error'
  | 'canceled'
  | 'refused'
  | 'error';

/** Statuses in which a run is still doing work (holds resources). */
export const ACTIVE_STATUSES: readonly RunStatus[] = [
  'queued',
  'preparing',
  'running',
  'policy_check',
  'publishing',
] as const;

/** Statuses from which no further transition is allowed. */
export const TERMINAL_STATUSES: readonly RunStatus[] = [
  'pr_opened',
  'no_fix',
  'policy_blocked',
  'budget_exceeded',
  'timeout',
  'provider_error',
  'canceled',
  'refused',
  'error',
] as const;

export function isActive(status: RunStatus): boolean {
  return ACTIVE_STATUSES.includes(status);
}

export function isTerminal(status: RunStatus): boolean {
  return TERMINAL_STATUSES.includes(status);
}

/**
 * What became of the pull request a run opened.
 *
 * `pr_opened` is a RUN status: it records that the run finished by leaving a
 * pull request behind, and it is never revisited. Whether that pull request is
 * still waiting on a human is a separate, mutable fact about the PR itself, so
 * it gets its own value: kept current by the `pull_request` webhook, and
 * re-checked against GitHub for the handful of rows the Overview renders.
 * `open` is the honest default for a row nothing has told us about yet.
 */
export type PrState = 'open' | 'merged' | 'closed';

export const PR_STATES: readonly PrState[] = ['open', 'merged', 'closed'] as const;

export function isPrState(v: unknown): v is PrState {
  return typeof v === 'string' && (PR_STATES as readonly string[]).includes(v);
}

/**
 * A non-fix action quellbot took. Lives here rather than in the ports layer so
 * the pure feed vocabulary (domain/feed.ts) can name the kinds without
 * depending on an adapter interface.
 */
export type ActivityKind = 'review' | 'ci_triage' | 'reply' | 'hotfix';

/** Agent-reported fine-grained phase, surfaced in the progress comment. */
export type SubPhase = 'analyzing' | 'fixing' | 'verifying';

/** How a run was triggered. */
export type TriggerSource = 'label' | 'slug_pattern' | 'command';

/** The recorded outcome of evaluating a trigger. */
export type TriggerVerdict =
  | 'accepted'
  | 'refused_permission'
  | 'refused_state'
  | 'refused_config'
  | 'refused_budget'
  | 'refused_credential'
  | 'coalesced';

/** Effective repository permission for an actor (GitHub's role names). */
export type RepoPermission = 'admin' | 'maintain' | 'write' | 'triage' | 'read' | 'none';

/** Permissions that may trigger a run (write and above). */
export const TRIGGER_PERMISSIONS: readonly RepoPermission[] = ['admin', 'maintain', 'write'] as const;

export function canTrigger(permission: RepoPermission): boolean {
  return TRIGGER_PERMISSIONS.includes(permission);
}

/** Model credential kinds. OAuth is the hard-required primary (D8). */
export type CredentialKind = 'claude_oauth_token' | 'anthropic_api_key';

/** Operator-facing counters (R24). */
export type CounterName =
  | 'unauthorized_triggers'
  | 'policy_blocks'
  | 'budget_aborts'
  | 'provider_errors'
  | 'machine_leaks'
  | 'webhook_bad_signature';

/** Token usage as reported by the model API. */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}
