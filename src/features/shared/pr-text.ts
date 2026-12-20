/**
 * The pull request's own words, as a review or a reply hands them to the model.
 */
import { fence } from '../../prompts/fence.ts';

/** The PR title and description, each fenced: both are written by the PR author. */
export function prTextSections(title: string, body: string): string {
  return `PR title:\n${fence('pr_title', title)}\n\nPR description:\n${fence('pr_body', body || '(none)')}\n\n`;
}
