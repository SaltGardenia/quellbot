/**
 * Rendering of GitHub-facing text: the PR body and the progress-comment
 * checklist. Pure string functions so they can be snapshot-tested for every
 * terminal state.
 */
import type { RunStatus, SubPhase } from '../domain/types.ts';
import { promptNote } from '../prompts/index.ts';

export interface RunReport {
  outcome: 'fixed' | 'no_fix' | 'crashed';
  summary: string;
  rootCause?: string;
  approach?: string;
  changedFiles?: string[];
  verification?: {
    attempted: boolean;
    /** Whether every one of the repository's test commands passed, when it names any. */
    passed?: boolean;
    /** The repository's setup commands, as they went before the agent started. */
    setup?: { command: string; exitCode: number; summary?: string }[];
    commands?: { command: string; exitCode: number; summary?: string }[];
    notVerified?: string[];
  };
  confidence?: 'high' | 'medium' | 'low';
  noFix?: { reason: string; investigated?: string; attempts?: string; askForHumans?: string };
  prTitle?: string;
}

function dollars(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

/**
 * A command as inline code. It is the repository's own config, which can hold
 * a backtick or a line break, so neither may end the code span early.
 */
function inlineCode(text: string): string {
  const flat = text.replace(/\s*\n\s*/g, ' ');
  const longest = Math.max(0, ...(flat.match(/`+/g) ?? []).map((m) => m.length));
  const ticks = '`'.repeat(longest + 1);
  return longest ? `${ticks} ${flat} ${ticks}` : `${ticks}${flat}${ticks}`;
}

function commandLine(c: { command: string; exitCode: number; summary?: string }): string {
  return `- ${inlineCode(c.command)} -> exit ${c.exitCode}${c.summary ? ` (${c.summary})` : ''}`;
}

/** The PR body: closing ref, cause, approach, verification, cost, disclosure. */
export function renderPrBody(input: {
  issueNumber: number;
  report: RunReport;
  costCents: number;
  model: string;
  baseSha: string;
  subscriptionCovered: boolean;
  /** The run's prompt stamp, such as `build@3`. */
  prompt?: string | null;
}): string {
  const { issueNumber, report, costCents, model, baseSha, subscriptionCovered } = input;
  const cost = subscriptionCovered ? `≈${dollars(costCents)} (subscription-covered)` : dollars(costCents);
  const lines: string[] = [];
  lines.push(`Fixes #${issueNumber}`, '');
  lines.push(`## Summary`, report.summary, '');
  if (report.rootCause) lines.push(`## Root cause`, report.rootCause, '');
  if (report.approach) lines.push(`## Approach`, report.approach, '');
  if (report.changedFiles?.length) {
    lines.push(`## Changes`, ...report.changedFiles.map((f) => `- \`${f}\``), '');
  }
  lines.push(`## Verification`);
  const v = report.verification;
  if (v?.setup?.length) {
    lines.push('Setup, before the agent started (`verify.setupCommands`):', ...v.setup.map(commandLine), '');
  }
  if (v?.attempted && v.commands?.length) {
    if (v.passed !== undefined) {
      lines.push(
        v.passed
          ? 'The sandbox ran the test commands (`verify.testCommands`) again on this change, and they passed:'
          : 'The sandbox ran the test commands (`verify.testCommands`) again on this change, and they did **not** all pass:',
      );
    }
    lines.push(...v.commands.map(commandLine));
  } else {
    lines.push('- No automated checks were run in the sandbox.');
  }
  if (report.verification?.notVerified?.length) {
    lines.push('', '_Not verified:_ ' + report.verification.notVerified.join('; '));
  }
  lines.push('');
  lines.push(`## Cost & model`, `- Model: \`${model}\``);
  if (input.prompt) lines.push(`- Prompt: \`${input.prompt}\``);
  lines.push(`- Cost: ${cost}`, `- Base: \`${baseSha.slice(0, 12)}\``, '');
  lines.push('---', '_Opened automatically by [quellbot](https://quellbot.dev). Review before merging._');
  return lines.join('\n');
}

const PHASES: { key: RunStatus | SubPhase; label: string }[] = [
  { key: 'queued', label: 'Queued' },
  { key: 'preparing', label: 'Preparing workspace' },
  { key: 'analyzing', label: 'Analyzing the issue' },
  { key: 'fixing', label: 'Implementing the fix' },
  { key: 'verifying', label: 'Running checks' },
  { key: 'publishing', label: 'Opening pull request' },
];

const TERMINAL_LABELS: Partial<Record<RunStatus, string>> = {
  pr_opened: 'Pull request opened',
  no_fix: 'No confident fix found',
  policy_blocked: 'Blocked by policy',
  budget_exceeded: 'Budget exceeded',
  timeout: 'Timed out',
  provider_error: 'Model provider error',
  canceled: 'Canceled',
  refused: 'Refused',
  error: 'Errored',
};

/** The single, edited-in-place progress comment. */
export function renderProgressComment(input: {
  status: RunStatus;
  subPhase?: SubPhase | null;
  costCents?: number;
  prUrl?: string;
  failure?: { reason: string; detail: string };
  prompt?: string | null;
}): string {
  const { status, subPhase, costCents, prUrl, failure } = input;
  // A finished run names the prompt that drove it, like every other comment.
  const stamp = input.prompt ? `\n\n<sub>quellbot · ${promptNote([input.prompt])}</sub>` : '';

  if (status === 'pr_opened' && prUrl) {
    return [
      `### quellbot: pull request opened ✅`,
      '',
      `[View the pull request](${prUrl})`,
      costCents !== undefined ? `\nCost: ${dollars(costCents)}` : '',
    ]
      .join('\n')
      .trim()
      .concat(stamp);
  }

  const terminalLabel = TERMINAL_LABELS[status];
  const isTerminalNonPr = terminalLabel && status !== 'pr_opened';
  if (isTerminalNonPr) {
    const parts = [`### quellbot: ${terminalLabel}`, ''];
    if (failure) parts.push(failure.detail, '');
    if (costCents !== undefined) parts.push(`Cost: ${dollars(costCents)}`);
    return parts.join('\n').trim() + stamp;
  }

  // In-progress checklist.
  const current = subPhase ?? status;
  const currentIdx = PHASES.findIndex((p) => p.key === current);
  const lines = ['### quellbot is working on this', ''];
  PHASES.forEach((p, i) => {
    const mark = i < currentIdx ? '[x]' : i === currentIdx ? '[ ]' : '[ ]';
    const bold = i === currentIdx ? `**${p.label}**` : p.label;
    lines.push(`- ${mark} ${bold}`);
  });
  return lines.join('\n');
}
