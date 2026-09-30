/**
 * The planning run: produce the plan for an issue on the account's own runner,
 * with the repository cloned so the agent can read the code.
 */
import type { EngineCred } from '../../shared/engine-types.ts';
import type { LaneId } from '../../shared/lane.ts';
import { PLAN_SYSTEM_PROMPT, planUserPrompt } from '../../shared/plan.ts';
import type { Runners } from '../shared/runner.ts';

export interface PlanInput {
  accountLogin: string;
  repoFullName: string;
  lane: LaneId;
  cred: EngineCred;
  model: string;
  effort?: string | undefined;
  baseBranch: string;
  cloneToken: string;
  issue: { number: number; title: string; body?: string | null | undefined };
  guidance: string | null;
  conventions?: string | undefined;
}

/**
 * Returns the plan text, or null if the run could not produce one. Invariant 8
 * applies here as everywhere: with no runner resolved there is no plan, and
 * nothing runs on the control plane instead.
 */
export async function runPlan(runners: Runners, opts: PlanInput): Promise<{ text: string; costUsd?: number } | null> {
  const run = runners.promptRun(opts.accountLogin, opts.repoFullName, opts.lane, {
    fullName: opts.repoFullName,
    baseBranch: opts.baseBranch,
    cloneToken: opts.cloneToken,
  });
  if (!run) {
    console.log(`[plan] ${opts.repoFullName}#${opts.issue.number}: no runner resolved; cannot plan`);
    return null;
  }
  const r = await run(
    opts.cred,
    opts.model,
    PLAN_SYSTEM_PROMPT,
    planUserPrompt({
      issueNumber: opts.issue.number,
      title: opts.issue.title,
      body: opts.issue.body,
      guidance: opts.guidance,
      conventions: opts.conventions,
    }),
    { ...(opts.effort ? { effort: opts.effort } : {}) },
  );
  if (!r?.text?.trim()) return null;
  return { text: r.text.trim(), ...(r.costUsd !== undefined ? { costUsd: r.costUsd } : {}) };
}
