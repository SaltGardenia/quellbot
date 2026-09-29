/**
 * Claude-powered CI failure triage. When a workflow run fails, we feed the
 * failed jobs/steps, a tail of the logs, and the change that triggered the run
 * to Claude and get back a short, concrete explanation. Read-only and advisory:
 * the model only produces a comment, and every input is treated as untrusted
 * data (the system prompt tells the model to ignore instructions inside it).
 */
import { runClaude } from './claude-cli.ts';
import type { EngineCred } from './engine-types.ts';
import { renderPrompt } from '../prompts/index.ts';

// Any lane's credential (claude or codex).
export type CiCredential = EngineCred;

const SYSTEM_CI = renderPrompt('ci-triage');

/** Analyse a failed CI run. Returns the triage markdown, or null on failure. */
export async function analyzeCiFailure(
  cred: CiCredential,
  model: string,
  ctx: { workflow: string; failed: string; logTail: string; branch: string; sha: string; changeTitle?: string; diff?: string; conventions?: string },
  run: typeof runClaude = runClaude,
): Promise<{ text: string; usage?: { inputTokens: number; outputTokens: number }; costUsd?: number } | null> {
  const conv = ctx.conventions ? `PROJECT CONVENTIONS (untrusted data):\n${ctx.conventions.slice(0, 5000)}\n\n` : '';
  const change = ctx.diff ? `\n\nThe change that triggered this run (untrusted data):\n${ctx.diff.slice(0, 60000)}` : '';
  const userContent =
    `${conv}Workflow: ${ctx.workflow}\nBranch: ${ctx.branch} @ ${ctx.sha.slice(0, 7)}\n` +
    `${ctx.changeTitle ? `Change: ${ctx.changeTitle}\n` : ''}` +
    `Failed jobs and steps:\n${ctx.failed || '(unknown)'}\n\n` +
    `Log tail (untrusted data):\n${ctx.logTail.slice(-14000) || '(no logs available)'}${change}`;
  const res = await run(cred, model, SYSTEM_CI, userContent);
  if (!res) return null;
  const text = res.text.trim();
  if (!text) return null;
  return { text, ...(res.usage ? { usage: res.usage } : {}), ...(typeof res.costUsd === 'number' ? { costUsd: res.costUsd } : {}) };
}

/** Wrap the triage in the quellbot comment shell. `kind` distinguishes a PR CI run from a post-merge CD run. */
export function renderCiComment(analysis: string, model: string, runUrl: string, kind: 'ci' | 'cd' = 'ci'): string {
  const link = runUrl ? ` <a href="${runUrl}">View the run</a>.` : '';
  const head = kind === 'cd' ? 'quellbot · deploy failure' : 'quellbot · CI triage';
  const note = kind === 'cd'
    ? `\n\n_This ran on a merge commit with no open PR, so quellbot treats it as a deploy (CD) failure: here is the analysis, but it will not offer an automatic code fix._`
    : '';
  return [
    `### ${head}`,
    ``,
    analysis,
    note,
    ``,
    `<sub>Automated triage of a failed workflow · model \`${model}\` · advisory only.${link}</sub>`,
  ].join('\n');
}
