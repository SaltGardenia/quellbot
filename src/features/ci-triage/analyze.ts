/**
 * CI failure triage. When a workflow run fails, the failed jobs and steps, a
 * tail of the logs and the change that triggered the run go to the model on
 * the account's lane, which returns a short, concrete explanation. Read-only and advisory:
 * the model only produces a comment, and every input is treated as untrusted
 * data (the system prompt tells the model to ignore instructions inside it).
 */
import type { CommentStyle } from '../../config/schema.ts';
import type { EngineCred, EngineRun } from '../../ports/index.ts';
import { fence } from '../../prompts/fence.ts';
import { promptNote, promptPerStyle, promptStamp, renderPrompt } from '../../prompts/index.ts';

const SYSTEM_CI = promptPerStyle((style) => renderPrompt('ci-triage', {}, style));

/** What the triage is told about a failed run. */
export interface CiContext {
  workflow: string;
  failed: string;
  logTail: string;
  branch: string;
  sha: string;
  changeTitle?: string;
  diff?: string;
  conventions?: string;
}

/**
 * The user message for CI triage. Every field came from GitHub or the
 * repository (a workflow name, a branch name or a job name is as attacker
 * controlled as the logs), so each one is fenced.
 */
export function ciUserPrompt(ctx: CiContext): string {
  const conv = ctx.conventions
    ? `PROJECT CONVENTIONS (from the repository):\n${fence('conventions', ctx.conventions.slice(0, 5000))}\n\n`
    : '';
  const change = ctx.diff ? `\n\nThe change that triggered this run:\n${fence('diff', ctx.diff.slice(0, 60000))}` : '';
  return (
    `${conv}The CI run:\n${fence('ci_run', `Workflow: ${ctx.workflow}\nBranch: ${ctx.branch} @ ${ctx.sha.slice(0, 7)}`)}\n\n` +
    `${ctx.changeTitle ? `Change title:\n${fence('change_title', ctx.changeTitle)}\n\n` : ''}` +
    `Failed jobs and steps:\n${fence('ci_jobs', ctx.failed || '(unknown)')}\n\n` +
    `Log tail:\n${fence('ci_log', ctx.logTail.slice(-14000) || '(no logs available)')}${change}`
  );
}

/** Analyse a failed CI run, in the repository's writing style. Returns the triage markdown, or null on failure. */
export async function analyzeCiFailure(
  cred: EngineCred,
  model: string,
  ctx: CiContext,
  run: EngineRun,
  style: CommentStyle = 'plain',
): Promise<{ text: string; usage?: { inputTokens: number; outputTokens: number }; costUsd?: number } | null> {
  const res = await run(cred, model, SYSTEM_CI[style], ciUserPrompt(ctx));
  if (!res) return null;
  const text = res.text.trim();
  if (!text) return null;
  return { text, ...(res.usage ? { usage: res.usage } : {}), ...(typeof res.costUsd === 'number' ? { costUsd: res.costUsd } : {}) };
}

/** Wrap the triage in the quellbot comment shell. `kind` distinguishes a PR CI run from a post-merge CD run. */
export function renderCiComment(analysis: string, model: string, runUrl: string, kind: 'ci' | 'cd' = 'ci'): string {
  const link = runUrl ? ` <a href="${runUrl}">View the run</a>.` : '';
  const head = kind === 'cd' ? 'quellbot · deploy failure' : 'quellbot · CI triage';
  const note =
    kind === 'cd'
      ? `\n\n_This ran on a merge commit with no open PR, so quellbot treats it as a deploy (CD) failure: here is the analysis, but it will not offer an automatic code fix._`
      : '';
  return [
    `### ${head}`,
    ``,
    analysis,
    note,
    ``,
    `<sub>Automated triage of a failed workflow · model \`${model}\` · ${promptNote([promptStamp('ci-triage')])} · advisory only.${link}</sub>`,
  ].join('\n');
}
