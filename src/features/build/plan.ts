/**
 * The planning run: produce the plan for an issue on the account's own runner,
 * with the repository cloned so the agent can read the code.
 */
import type { LaneId } from '../../lanes/index.ts';
import type { EngineCred, Runners } from '../../ports/index.ts';
import { alertingRun, type Notify } from '../shared/notify.ts';
import { fence, maintainerInstruction } from '../../prompts/fence.ts';
import { renderPrompt } from '../../prompts/index.ts';
import { logger } from '../../shared/log.ts';

const log = logger('plan');

/** The system prompt for a planning run. */
const PLAN_SYSTEM_PROMPT = renderPrompt('plan');

/** The user prompt for a planning run. */
export function planUserPrompt(opts: {
  issueNumber: number;
  title: string;
  body: string | null | undefined;
  guidance?: string | null;
  conventions?: string | undefined;
}): string {
  // `guidance` is what a maintainer typed after `/build`, and the command only
  // runs for someone who passed the write-permission check, so it is the one
  // unfenced instruction. Everything else came from GitHub or the repository.
  return [
    `Issue #${opts.issueNumber}:`,
    fence('issue_title', opts.title),
    fence('issue_body', opts.body?.trim() || '(no description)'),
    opts.guidance?.trim() ? `\n${maintainerInstruction(opts.guidance.trim())}` : '',
    opts.conventions?.trim() ? `\nThis repository's conventions:\n${fence('conventions', opts.conventions.slice(0, 20_000))}` : '',
    '',
    'Write the implementation plan.',
  ].join('\n');
}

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
  /** Raises the alert for a rejected credential or a rate limit the sandbox reports. */
  notify: Notify;
}

/**
 * Returns the plan text, or null if the run could not produce one. Invariant 8
 * applies here as everywhere: with no runner resolved there is no plan, and
 * nothing runs on the control plane instead.
 */
export async function runPlan(runners: Runners, opts: PlanInput): Promise<{ text: string; costUsd?: number } | null> {
  const onRunner = runners.promptRun(opts.accountLogin, opts.repoFullName, opts.lane, {
    fullName: opts.repoFullName,
    baseBranch: opts.baseBranch,
    cloneToken: opts.cloneToken,
  });
  if (!onRunner) {
    log.info(`${opts.repoFullName}#${opts.issue.number}: no runner resolved; cannot plan`);
    return null;
  }
  const run = alertingRun(onRunner, opts.notify, opts.accountLogin, opts.repoFullName);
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
