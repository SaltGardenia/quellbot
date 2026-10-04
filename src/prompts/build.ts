/**
 * The build prompt: what the agent inside a fix sandbox is told to do.
 *
 * The control plane renders it from `prompts/build.md` and hands it to the
 * sandbox over the task callback, the same way a prompt run gets its prompt,
 * so the sandbox script holds no prompt text and both lanes read the same
 * words. Only the verification step differs: the claude image ships a
 * `verifier` subagent, and codex reviews its own diff against the same
 * checklist.
 */
import type { LaneId } from '../lanes/index.ts';
import { fence, maintainerInstruction, PRIOR_PLAN_LABEL } from './fence.ts';
import { renderPrompt } from './index.ts';

export interface BuildPromptInput {
  issue: { number: number; title: string; body: string | null };
  /** What a maintainer with write access typed after `/build`: the one instruction. */
  guidance: string | null;
  /** The plan from the planning run: an earlier model step's output, fenced as data. */
  plan?: string | null | undefined;
}

/** How each lane checks its own change before it finishes. */
const VERIFY_LINE: Record<LaneId, string> = {
  claude: "use the 'verifier' subagent to review your git diff for correctness, scope, security and tests, and address anything it flags.",
  codex:
    'review your full git diff as a skeptical reviewer would, in this order: correctness (it fixes the root cause and adds no new bug), scope (nothing unrelated, nothing under .github/), security (no injection, secret exposure or weakened auth), tests (run and passing, the bug covered where sensible) and conventions. Address anything questionable.',
};

/** Render the build prompt for one run on one lane. */
export function buildPrompt(input: BuildPromptInput, lane: LaneId): string {
  const plan = input.plan?.trim();
  const guidance = input.guidance?.trim();
  return renderPrompt('build', {
    issueNumber: input.issue.number,
    issueText: `${fence('issue_title', input.issue.title)}\n${fence('issue_body', input.issue.body ?? '')}`,
    planBlock: plan ? `${PRIOR_PLAN_LABEL}\n${fence('plan', plan)}` : '',
    // The guidance reaches a run only from a `/build` comment whose author
    // passed the write-permission check, so it is the one unfenced line.
    guidanceBlock: guidance ? maintainerInstruction(guidance) : '',
    verifyLine: VERIFY_LINE[lane],
  });
}
