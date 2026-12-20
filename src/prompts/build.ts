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
import type { RepoConfig } from '../config/schema.ts';
import type { LaneId } from '../lanes/index.ts';
import { fence, maintainerInstruction, PRIOR_PLAN_LABEL } from './fence.ts';
import { renderPrompt } from './index.ts';

export interface BuildPromptInput {
  issue: { number: number; title: string; body: string | null };
  /** What a maintainer with write access typed after `/build`: the one instruction. */
  guidance: string | null;
  /** The plan from the planning run: an earlier model step's output, fenced as data. */
  plan?: string | null | undefined;
  /** The repository's quellbot.yml from its default branch: its setup and test commands, fenced as repository config. */
  config?: { verify: Pick<RepoConfig['verify'], 'setupCommands' | 'testCommands'> } | undefined;
}

/** How each lane checks its own change before it finishes. */
const VERIFY_LINE: Record<LaneId, string> = {
  claude: "use the 'verifier' subagent to review your git diff for correctness, scope, security and tests, and address anything it flags.",
  codex:
    'review your full git diff as a skeptical reviewer would, in this order: correctness (it fixes the root cause and adds no new bug), scope (nothing unrelated, nothing under .github/), security (no injection, secret exposure or weakened auth), tests (run and passing, the bug covered where sensible) and conventions. Address anything questionable.',
};

/** Step 4 when the repository names no test commands: the agent finds the tests itself. */
export const TEST_LINE =
  'If the project has tests, run them and make them pass. Add or adjust a test that covers the bug when it is sensible and cheap to do so.';

/** Step 4 when it does: run exactly those, because the sandbox runs them again afterwards. */
export const NAMED_TEST_LINE =
  'Run the test commands listed above, exactly as written, from the repository root, and make them pass. Add or adjust a test that covers the bug when it is sensible and cheap to do so.';

/**
 * The repository's own setup and test commands, as the build prompt shows
 * them. They come from quellbot.yml on the default branch, so they are fenced
 * as repository config like any other text the repository supplies, never
 * labelled as an instruction. JSON keeps a command with quotes or a line
 * break unambiguous. `ids` is only for snapshots that need stable fence ids.
 */
export function commandsBlock(
  verify: { setupCommands: readonly string[]; testCommands: readonly string[] } | undefined,
  ids: { setup?: string; test?: string } = {},
): string {
  const setup = verify?.setupCommands ?? [];
  const tests = verify?.testCommands ?? [];
  if (!setup.length && !tests.length) return '';
  const lines = ["The repository's quellbot.yml names the commands that set this project up and test it, as JSON lists:"];
  if (setup.length) lines.push(fence('setup_commands', JSON.stringify(setup), ids.setup));
  if (tests.length) lines.push(fence('test_commands', JSON.stringify(tests), ids.test));
  if (setup.length)
    lines.push('The sandbox ran the setup commands before you started; if the project still looks unprepared, run them again yourself.');
  if (tests.length)
    lines.push('When you finish, the sandbox runs the test commands again on your change and reports the result on the pull request.');
  return lines.join('\n');
}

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
    commandsBlock: commandsBlock(input.config?.verify),
    testLine: input.config?.verify.testCommands.length ? NAMED_TEST_LINE : TEST_LINE,
    verifyLine: VERIFY_LINE[lane],
  });
}
