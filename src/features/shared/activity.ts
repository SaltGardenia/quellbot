/**
 * Recording what a feature spent. Every non-fix action (a plan, a review, a
 * reply, CI triage, release notes, labels) lands in the activity ledger the
 * console and the monthly cap read, with its cost worked out the same way.
 */
import type { ActivityKind, ActivityStore } from '../../ports/index.ts';
import { reportedCostCents } from '../../shared/cost.ts';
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
  /** The prompts that produced it, from `promptStamp`, joined with ", ". */
  prompt?: string | undefined;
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
        costCents: reportedCostCents(input),
        model: input.model,
        note: input.note,
        ...(input.url ? { url: input.url } : {}),
        ...(input.prompt ? { prompt: input.prompt } : {}),
      });
    } catch (err) {
      log.error('failed', { err });
    }
  };
}
