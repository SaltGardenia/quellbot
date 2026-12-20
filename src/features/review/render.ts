/**
 * How a review reads on GitHub: the live progress comment, the formal verdict,
 * the summary comment, the re-review delta and each inline finding.
 */
import type { RepoConfig } from '../../config/schema.ts';
import type { Finding, OpenThread, ReviewResult } from './analyze.ts';
import type { FullReviewReason } from './scope.ts';
import { promptNote } from '../../prompts/index.ts';

/** `comments.verbosity` from the repository's quellbot.yml. */
export type Verbosity = RepoConfig['comments']['verbosity'];

const SEV_ICON: Record<Finding['severity'], string> = { blocker: '🔴', warning: '🟠', nit: '🔵', praise: '🟢' };
const SEV_ORDER: Record<Finding['severity'], number> = { blocker: 0, warning: 1, nit: 2, praise: 3 };

function escapeMd(s: string): string {
  return s.replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Hidden marker so we can find and update quellbot's own summary comment on re-review. */
export const REVIEW_MARKER = '<!-- quellbot-review -->';

const SEV_LABEL: Record<Finding['severity'], string> = { blocker: 'blocker', warning: 'warning', nit: 'nit', praise: 'praise' };

function badgeFor(findings: Finding[]): string {
  const counts: Record<string, number> = {};
  for (const f of findings) counts[f.severity] = (counts[f.severity] ?? 0) + 1;
  return (
    (['blocker', 'warning', 'nit', 'praise'] as const)
      .filter((sev) => counts[sev])
      .map((sev) => `${SEV_ICON[sev]} ${counts[sev]} ${sev}${counts[sev]! > 1 ? 's' : ''}`)
      .join(' · ') || 'no findings'
  );
}

/** The live progress comment, edited in place as the review proceeds. */
export function renderProgress(stage: 'start' | 'reading' | 'reviewing', reReview: boolean): string {
  const order: Array<'start' | 'reading' | 'reviewing'> = ['start', 'reading', 'reviewing'];
  const at = order.indexOf(stage);
  const steps = ['Reading the diff', 'Checking it against your conventions', 'Writing the review'];
  const list = steps.map((label, i) => `- ${i < at ? '✅' : i === at ? '⏳' : '⬜'} ${label}`).join('\n');
  return [
    `### quellbot review`,
    ``,
    `👀 ${reReview ? 'Re-reviewing after new commits' : 'Reviewing this pull request'}…`,
    ``,
    list,
    ``,
    `<sub>quellbot is working. This comment updates in place with the summary.</sub>`,
    REVIEW_MARKER,
  ].join('\n');
}

/** The troubleshooting section for a review that did not happen. */
const FAILED_REVIEW_HELP = 'https://quellbot.dev/docs/help/troubleshooting#a-review-failed';

/**
 * What replaces the progress comment when a review produced nothing. `answered`
 * says whether the model replied at all: no reply usually means the sandbox did
 * not start or the credential was refused, which a person has to fix, while a
 * reply that was not a review is usually gone on a retry.
 */
export function renderFailedReview(answered: boolean): string {
  const why = answered
    ? 'The model answered, but not with a review I could read, so I posted no findings. This is usually a one-off.'
    : 'The review run ended without an answer, so I posted no findings. Usually the sandbox did not start, or the model provider refused the credential. The server log says which.';
  return `${why}\n\n**To retry**, comment \`/review\` or push a commit. If it fails again, see [what to check](${FAILED_REVIEW_HELP}).`;
}

/** The GitHub review verdict a set of findings implies. */
export type ReviewVerdict = 'approve' | 'request_changes' | 'comment';

/**
 * Decide the verdict. A blocker requests changes. Otherwise a warning, or an
 * earlier finding still open (`openThreads`, on a re-review), is a comment.
 * Only when everything is addressed and nothing new was found does it
 * approve, which is what lets a converging PR end at "Approved" instead of
 * looping.
 */
export function verdictFor(findings: Finding[], openThreads = 0): ReviewVerdict {
  if (findings.some((f) => f.severity === 'blocker')) return 'request_changes';
  if (openThreads > 0 || findings.some((f) => f.severity === 'warning')) return 'comment';
  return 'approve';
}

/** Map a verdict to the GitHub review event. */
export function verdictEvent(v: ReviewVerdict): 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT' {
  return v === 'approve' ? 'APPROVE' : v === 'request_changes' ? 'REQUEST_CHANGES' : 'COMMENT';
}

/** The headline banner for a verdict (H2 so it stands out in the PR timeline). */
function verdictBanner(v: ReviewVerdict): string {
  if (v === 'request_changes') return `## 🔴 Changes requested`;
  if (v === 'approve') return `## ✅ Looks good`;
  return `## 🟠 Review comments`;
}

/** " · prompt `review@3`" for a footer, or '' when no prompt is named. */
function promptPart(prompts: readonly string[]): string {
  return prompts.length ? ` · ${promptNote(prompts)}` : '';
}

/** Short body attached to the formal review (APPROVE/REQUEST_CHANGES/COMMENT); the full write-up lives in the summary comment. */
export function renderReviewStub(verdict: ReviewVerdict, model: string, prompts: readonly string[] = []): string {
  return `${verdictBanner(verdict)}\n\n<sub>quellbot review · model \`${model}\`${promptPart(prompts)} · full summary in the comment below · advisory only, a human still decides.</sub>`;
}

const SEV_PLURAL: Record<Finding['severity'], string> = { blocker: 'Blockers', warning: 'Warnings', nit: 'Nits', praise: 'Praise' };
const SEV_LIST_ORDER = ['blocker', 'warning', 'nit', 'praise'] as const;

/** One "- `file:line` - note" bullet. */
function findingBullet(f: Finding): string {
  const loc = f.line ? `\`${f.file}:${f.line}\`` : `\`${f.file}\``;
  return `- ${SEV_ICON[f.severity]} ${loc} - ${escapeMd(f.note)}`;
}

/**
 * Group findings into collapsible severity sections, blockers open by default
 * (every section with `openAll`), the rest collapsed, each capped so a noisy
 * PR never becomes a wall of text.
 */
function findingsAccordion(findings: Finding[], perSectionCap = 10, openAll = false): string {
  const sections: string[] = [];
  for (const sev of SEV_LIST_ORDER) {
    const items = findings.filter((f) => f.severity === sev);
    if (!items.length) continue;
    const shown = items.slice(0, perSectionCap).map(findingBullet);
    if (items.length > perSectionCap) shown.push(`- …and ${items.length - perSectionCap} more.`);
    const open = openAll || sev === 'blocker' ? ' open' : '';
    sections.push(
      `<details${open}><summary>${SEV_ICON[sev]} ${SEV_PLURAL[sev]} (${items.length})</summary>\n\n${shown.join('\n')}\n</details>`,
    );
  }
  return sections.join('\n');
}

/** The counts line: "🔴 2 blockers · 🟠 5 warnings · 💬 12 inline on the diff". */
function statLine(findings: Finding[], placedCount: number): string {
  const badge = badgeFor(findings);
  const inline = placedCount ? `💬 ${placedCount} inline on the diff` : '';
  return [badge === 'no findings' ? '' : `**${badge}**`, inline].filter(Boolean).join(' · ');
}

/** Why a re-review read the whole pull request instead of only the new commits. */
const FULL_REVIEW_NOTE: Record<FullReviewReason, string> = {
  rewritten:
    '_Re-reviewed the whole pull request: the branch was rebased or force-pushed since my last review, so I reviewed its own diff against the base branch instead of just the new commits._',
  'base-merged':
    '_Re-reviewed the whole pull request: the base branch was merged into it since my last review, so I reviewed its own diff against the base branch instead of just the new commits._',
};

/**
 * The final summary comment. Inline findings are posted separately; `unplaced`
 * are those we could not anchor to a diff line.
 *
 * `verbosity` changes only how much context surrounds the findings, never
 * which findings are shown: `quiet` leaves the walkthrough out, `normal` folds
 * it and every section but the blockers, `detailed` opens them all.
 */
export function renderSummaryComment(
  r: ReviewResult,
  model: string,
  unplaced: Finding[],
  opts: {
    reReview: boolean;
    fullReason?: FullReviewReason;
    placedCount: number;
    largeAdds?: number;
    largeThreshold?: number;
    verbosity?: Verbosity;
    configProblem?: string;
  },
): string {
  const verbosity = opts.verbosity ?? 'normal';
  const verdict = verdictFor(r.findings);
  const parts: string[] = [verdictBanner(verdict), ``];
  if (opts.reReview) parts.push(opts.fullReason ? FULL_REVIEW_NOTE[opts.fullReason] : `_Re-reviewed after new commits._`, ``);
  parts.push(escapeMd(r.summary), ``);
  const stats = statLine(r.findings, opts.placedCount);
  if (stats) parts.push(stats, ``);
  if (opts.configProblem) {
    parts.push(`> \`.github/quellbot.yml\` is invalid, so this review used the defaults: ${opts.configProblem}.`, ``);
  }
  if (opts.largeAdds && opts.largeThreshold && opts.largeAdds > opts.largeThreshold) {
    parts.push(
      `> This PR adds ${opts.largeAdds.toLocaleString()} lines, over your ${opts.largeThreshold.toLocaleString()}-line threshold. Large PRs are harder to review well, so consider splitting future changes. I reviewed it anyway.`,
      ``,
    );
  }
  const walk = verbosity === 'quiet' ? '' : renderWalkthrough(r.walkthrough, verbosity === 'detailed');
  if (walk) parts.push(walk, ``);
  // The accordion lists findings that could not be anchored inline (placed ones
  // live on the diff). Keeps the summary scannable instead of a flat list.
  const accordion = findingsAccordion(unplaced, 10, verbosity === 'detailed');
  if (accordion) parts.push(accordion, ``);
  else if (!opts.placedCount && !r.findings.length) parts.push(`_No specific findings. This looks clean._`, ``);
  parts.push(
    `<sub>Automated review by quellbot · model \`${model}\`${promptPart(r.prompts ?? [])} · advisory only, a human still decides. Mention @quellbot to discuss.</sub>`,
    REVIEW_MARKER,
  );
  return parts.join('\n');
}

/**
 * A fresh comment posted on a re-review (in addition to updating the summary),
 * so the author gets a notification with a clear delta: what the new commits
 * fixed, what still stands, and what they newly introduced. Kept scannable:
 * new findings are shown, fixed and still-open are collapsed and capped.
 */
export function renderReReviewDelta(opts: {
  fixed: OpenThread[];
  remaining: OpenThread[];
  newFindings: Finding[];
  placedCount: number;
  model: string;
  /** The prompts behind this update: the review, plus the thread check when one ran. */
  prompts?: readonly string[];
}): string {
  const threadLine = (t: OpenThread): string => `- \`${t.file}${t.line ? `:${t.line}` : ''}\` - ${escapeMd(t.note)}`;
  // Verdict for the update: new blockers request changes; anything still open is
  // at most a comment; a fully clean slate approves.
  const verdict: ReviewVerdict = opts.newFindings.some((f) => f.severity === 'blocker')
    ? 'request_changes'
    : opts.remaining.length || opts.newFindings.length
      ? 'comment'
      : 'approve';
  const stat =
    [
      opts.fixed.length ? `✅ ${opts.fixed.length} fixed` : '',
      opts.remaining.length ? `🟠 ${opts.remaining.length} still open` : '',
      opts.newFindings.length ? `🆕 ${opts.newFindings.length} new` : '',
    ]
      .filter(Boolean)
      .join(' · ') || 'No change since the last review.';

  const parts: string[] = [`## 🔁 quellbot re-review`, ``, stat, ``];

  if (opts.newFindings.length) {
    parts.push(`### 🆕 New in these commits${opts.placedCount ? ` (${opts.placedCount} left inline on the diff)` : ''}`, ``);
    parts.push(findingsAccordion([...opts.newFindings].sort((a, b) => SEV_ORDER[a.severity] - SEV_ORDER[b.severity])), ``);
  }
  if (opts.fixed.length) {
    const lines = opts.fixed.slice(0, 15).map(threadLine);
    if (opts.fixed.length > 15) lines.push(`- …and ${opts.fixed.length - 15} more.`);
    parts.push(`<details><summary>✅ Fixed and resolved (${opts.fixed.length})</summary>\n\n${lines.join('\n')}\n</details>`, ``);
  }
  if (opts.remaining.length) {
    const lines = opts.remaining.slice(0, 15).map(threadLine);
    if (opts.remaining.length > 15) lines.push(`- …and ${opts.remaining.length - 15} more in the review threads above.`);
    parts.push(`<details><summary>🟠 Still open (${opts.remaining.length})</summary>\n\n${lines.join('\n')}\n</details>`, ``);
  }
  if (!opts.fixed.length && !opts.remaining.length && !opts.newFindings.length) {
    parts.push(`Nothing changed in my findings: the previous review still stands and these commits introduced no new issues.`, ``);
  }
  parts.push(
    `<sub>${verdict === 'approve' ? '✅ Approving. ' : verdict === 'request_changes' ? '🔴 Requesting changes. ' : ''}quellbot re-review · model \`${opts.model}\`${promptPart(opts.prompts ?? [])} · advisory only, a human still decides.</sub>`,
  );
  return parts.join('\n');
}

/** A collapsible per-file walkthrough table for the summary comment, or '' if empty. */
function renderWalkthrough(rows?: Array<{ file: string; change: string }>, open = false): string {
  if (!rows?.length) return '';
  const body = rows.map((r) => `| \`${escapeMd(r.file)}\` | ${escapeMd(r.change)} |`).join('\n');
  return [
    `<details${open ? ' open' : ''}><summary>📋 Walkthrough (${rows.length} ${rows.length > 1 ? 'files' : 'file'})</summary>`,
    ``,
    `| File | Change |`,
    `| --- | --- |`,
    body,
    ``,
    `</details>`,
  ].join('\n');
}

/** Body for a single inline review comment anchored to a diff line. */
export function inlineBody(f: Finding, prompts: readonly string[] = []): string {
  const head = `${SEV_ICON[f.severity]} **${SEV_LABEL[f.severity]}** ${escapeMd(f.note)}`;
  const suggestion = suggestionBlock(f);
  return `${head}${suggestion}\n\n<sub>quellbot · advisory${promptPart(prompts)}. Reply and mention @quellbot to discuss.</sub>`;
}

/**
 * Render a committable GitHub ```suggestion block when the finding carries an
 * exact replacement. GitHub anchors the suggestion to the comment's line range,
 * so the body just needs the replacement text; we normalise line endings and
 * strip any accidental fence the model wrapped it in. Empty string when there
 * is no suggestion (so nits and prose comments render unchanged).
 */
function suggestionBlock(f: Finding): string {
  if (!f.suggestion) return '';
  let text = f.suggestion.replace(/\r\n/g, '\n').replace(/\n+$/, '');
  // Defensively unwrap a fenced block if the model included one despite the prompt.
  const fenced = text.match(/^```[a-zA-Z]*\n([\s\S]*?)\n```$/);
  if (fenced) text = fenced[1]!;
  return `\n\n\`\`\`suggestion\n${text}\n\`\`\``;
}
