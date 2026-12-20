/**
 * The chrome every quellbot comment shares: a "### quellbot" heading, the body,
 * an optional small-print footer, and an optional hidden marker a later run
 * finds the comment by. One renderer, so the voice and the layout cannot drift
 * between features.
 */

import { promptNote } from '../../prompts/index.ts';

/** The words that mark a comment as quellbot's advisory output. */
export const ADVISORY_MARK = 'quellbot · advisory';

/**
 * The small-print footer: advisory, which model wrote it when that is worth
 * saying, and which prompt versions (`promptStamp`) produced it, so a change
 * in what quellbot says can be traced to the prompt wording behind it.
 */
export function advisoryFooter(model?: string, prompts: readonly string[] = []): string {
  const parts = [ADVISORY_MARK, model ? `model \`${model}\`` : '', promptNote(prompts)].filter(Boolean);
  return `<sub>${parts.join(' · ')}.</sub>`;
}

export interface CommentParts {
  /** Heading text after "### ". Defaults to "quellbot"; null for no heading (a reply in a thread). */
  heading?: string | null;
  body: string;
  /** Small print under the body, usually advisoryFooter(). */
  footer?: string;
  /** A hidden marker on its own last line. */
  marker?: string;
}

export function renderComment(parts: CommentParts): string {
  const heading = parts.heading === undefined ? 'quellbot' : parts.heading;
  return (
    (heading ? `### ${heading}\n\n` : '') +
    parts.body +
    (parts.footer ? `\n\n${parts.footer}` : '') +
    (parts.marker ? `\n${parts.marker}` : '')
  );
}
