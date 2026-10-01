/**
 * Recording what a feature spent. Every non-fix action (a plan, a review, a
 * reply, CI triage, release notes, labels) lands in the activity ledger the
 * console and the monthly cap read, with its cost worked out the same way.
 */
import type { ActivityKind, ActivityStore } from '../../ports/index.ts';
import { computeCostCents, isPriced } from '../../shared/cost.ts';
import { logger } from '../../shared/log.ts';

const log = logger('activity');

export interface ActivityInput {
  prNumber?: number | undefined;
  usage?: { inputTokens: number; outputTokens: number } | undefined;
  /** The CLI's own reported cost in USD. */
  costUsd?: number | undefined;
  model: string;
  note: string;
  url?: string | undefined;
}

/**
 * The cost of one action in whole cents. The CLI's own reported cost wins (it
 * folds in cache read and write pricing); a token-count estimate is the
 * fallback only when the CLI reported none. Cents round UP, so the cap never
 * under-counts, but a float like 0.12 * 100 = 12.000000000000002 is not
 * pushed into the next cent.
 */
export function activityCostCents(input: Pick<ActivityInput, 'costUsd' | 'usage' | 'model'>): number {
  if (typeof input.costUsd === 'number' && input.costUsd > 0) return Math.ceil(input.costUsd * 100 - 1e-9);
  return input.usage && isPriced(input.model) ? computeCostCents(input.usage, input.model) : 0;
}

export type RecordActivity = (account: string, repo: string, kind: ActivityKind, ref: string, input: ActivityInput) => Promise<void>;

/** Record an action as activity so the console counts it. Best-effort: never throws. */
export function activityRecorder(activity: Pick<ActivityStore, 'record'>): RecordActivity {
  return async (account, repo, kind, ref, input) => {
    try {
      await activity.record({
        account: account.toLowerCase(),
        repo,
        kind,
        ref,
        ...(input.prNumber ? { prNumber: input.prNumber } : {}),
        costCents: activityCostCents(input),
        model: input.model,
        note: input.note,
        ...(input.url ? { url: input.url } : {}),
      });
    } catch (err) {
      log.error('failed', { err });
    }
  };
}
