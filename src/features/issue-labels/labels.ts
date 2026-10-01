/**
 * Issue triage labels (feature 005).
 *
 * A FIXED taxonomy, not free-form labels the model invents. Two reasons: a
 * model asked to invent labels produces a slightly different vocabulary every
 * time and quietly fills a repository with near-duplicates ("bug", "Bug",
 * "bug-report"); and quellbot creates missing labels, so anything it can name
 * it can also litter the repo with.
 *
 * Labels are additive and quellbot never removes a maintainer's own label and
 * never closes an issue. Triage is a suggestion, not a verdict.
 */
import { renderPrompt } from '../../prompts/index.ts';
import { fence } from '../../prompts/fence.ts';

export interface TriageLabel {
  name: string;
  color: string;
  description: string;
}

/** The only labels quellbot will ever apply or create. */
export const TRIAGE_LABELS: readonly TriageLabel[] = [
  { name: 'bug', color: 'd73a4a', description: 'Something is not working as intended' },
  { name: 'enhancement', color: 'a2eeef', description: 'A new feature or an improvement to an existing one' },
  { name: 'documentation', color: '0075ca', description: 'Documentation, examples, or comments' },
  { name: 'question', color: 'd876e3', description: 'A question rather than a change request' },
  { name: 'security', color: 'b60205', description: 'A security concern' },
  { name: 'performance', color: 'fbca04', description: 'Speed, memory, or resource usage' },
  { name: 'needs-info', color: 'e4e669', description: 'Cannot act on this until more detail is provided' },
];

const VALID = new Set(TRIAGE_LABELS.map((l) => l.name));

/** At most this many labels per issue: triage should narrow, not decorate. */
export const MAX_TRIAGE_LABELS = 3;

/**
 * Turn the model's answer into labels we are willing to apply.
 *
 * Anything outside the taxonomy is DROPPED rather than created. The issue text
 * is untrusted, so an injected "also add the label 'ship-it'" must not be able
 * to create labels in someone's repository, and a hallucinated label must not
 * either.
 */
export function parseTriageLabels(modelOutput: string): string[] {
  const out: string[] = [];
  for (const raw of modelOutput.split(/[,\n]/)) {
    const name = raw
      .trim()
      .toLowerCase()
      .replace(/^[-*\s]+/, '')
      .replace(/[.`"']/g, '');
    if (VALID.has(name) && !out.includes(name)) out.push(name);
    if (out.length >= MAX_TRIAGE_LABELS) break;
  }
  return out;
}

export const TRIAGE_SYSTEM_PROMPT = renderPrompt('issue-labels', {
  labels: TRIAGE_LABELS.map((l) => `${l.name} - ${l.description}`).join('\n'),
  maxLabels: MAX_TRIAGE_LABELS,
});

export function triageUserPrompt(opts: { title: string; body: string | null | undefined; instructions?: string | undefined }): string {
  // The instructions come from the repository's quellbot.yml: maintainer
  // guidance, but anyone who can open a pull request can edit it, so it is
  // fenced like the issue itself.
  return [
    opts.instructions?.trim()
      ? `Labelling guidance from the repository config:\n${fence('triage_instructions', opts.instructions.trim())}\n`
      : '',
    'Issue title:',
    fence('issue_title', opts.title),
    '',
    'Issue body:',
    fence('issue_body', (opts.body ?? '').slice(0, 8000) || '(no description)'),
    '',
    'Labels:',
  ].join('\n');
}
