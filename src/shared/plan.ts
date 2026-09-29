/**
 * The plan artifact (feature 005).
 *
 * quellbot's way of working is plan, then execute. The plan is not scratch
 * output: it is a durable, marked comment on the issue that `/build` finds and
 * builds from, so a maintainer can read what is about to happen, and so a
 * re-run does not silently re-plan something they already approved.
 */
import { renderPrompt } from '../prompts/index.ts';
import { fence, maintainerInstruction } from '../prompts/fence.ts';

/** Hidden marker identifying a quellbot plan comment. Mirrors REVIEW_MARKER. */
export const PLAN_MARKER = '<!-- quellbot-plan -->';

/** Version tag on the rendered body, so the format can change later. */
const BODY_MARK = '<!-- quellbot-plan-v1 -->';

export interface PlanArtifact {
  commentId: number;
  /** The plan text, with quellbot's own chrome stripped. */
  text: string;
}

export interface CommentLike {
  id: number;
  body: string;
  user?: { login?: string; type?: string } | undefined;
}

/**
 * Find the current plan on an issue.
 *
 * The newest marked comment wins: re-planning supersedes rather than
 * accumulates, and a maintainer scrolling the issue reads the same plan
 * `/build` will use.
 *
 * Only quellbot's own comments count. Anyone can paste the marker into a
 * comment, and treating that as a plan would let a non-maintainer put words in
 * quellbot's mouth and have them built.
 */
export function findPlan(comments: readonly CommentLike[], isOwn: (c: CommentLike) => boolean): PlanArtifact | null {
  for (let i = comments.length - 1; i >= 0; i--) {
    const c = comments[i]!;
    if (!c.body?.includes(PLAN_MARKER)) continue;
    if (!isOwn(c)) continue;
    const text = stripPlanChrome(c.body);
    // A plan someone emptied out is not a plan. Re-plan instead of building
    // from nothing, which is FR-002's "edited or deleted" case.
    if (!text.trim()) return null;
    return { commentId: c.id, text };
  }
  return null;
}

/** True when a comment was authored by quellbot itself. */
export function isQuellbotComment(c: CommentLike, botLogin: string): boolean {
  const login = (c.user?.login ?? '').toLowerCase();
  return login === botLogin.toLowerCase() || login === `${botLogin.toLowerCase()}[bot]`;
}

/**
 * Strip the heading, footer and markers, leaving the plan itself.
 *
 * The footer matters: it is an instruction to a HUMAN ("Reply /build to
 * implement this plan. Nothing has been changed yet"), and leaving it in meant
 * the builder received it as part of the plan it was told to follow, directly
 * contradicting the build it was doing. Everything from the `---` rule onward
 * is generated chrome, so the cut is there.
 */
export function stripPlanChrome(body: string): string {
  const lines = body
    .split('\n')
    .filter((l) => !l.includes(PLAN_MARKER) && !l.includes(BODY_MARK))
    .filter((l) => !/^###\s+quellbot\s+·\s+plan\s*$/i.test(l.trim()));
  // Drop from the LAST horizontal rule onward: the plan may legitimately
  // contain its own `---`, so the trailing one is the generated separator.
  const rule = lines.map((l) => l.trim()).lastIndexOf('---');
  return (rule === -1 ? lines : lines.slice(0, rule))
    .filter((l) => !/^<sub>.*<\/sub>\s*$/.test(l.trim()))
    .join('\n')
    .trim();
}

/** Render a plan comment. */
export function renderPlanComment(opts: {
  plan: string;
  issueNumber: number;
  model: string;
  /** When true, nothing is built until a maintainer replies `/build`. */
  awaitingApproval: boolean;
}): string {
  const footer = opts.awaitingApproval
    ? `Reply **\`/build\`** to implement this plan. Nothing has been changed yet.`
    : `Implementing this now. The pull request will appear on this issue when it is ready.`;
  return [
    '### quellbot · plan',
    '',
    opts.plan.trim(),
    '',
    '---',
    footer,
    '',
    `<sub>quellbot · plan for #${opts.issueNumber} · model \`${opts.model}\`. Edit or delete this comment to make quellbot plan again.</sub>`,
    BODY_MARK,
    PLAN_MARKER,
  ].join('\n');
}

/** The system prompt for a planning run. */
export const PLAN_SYSTEM_PROMPT = renderPrompt('plan');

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
