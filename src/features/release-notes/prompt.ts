/**
 * The user message for drafting release notes. Tag names, the release name and
 * every commit subject were written on GitHub, so all of it is fenced.
 */
import { fence } from '../../prompts/fence.ts';

export function releaseNotesUserPrompt(opts: {
  tag: string;
  name?: string | null | undefined;
  previousTag: string;
  commits: ReadonlyArray<{ message: string; author?: string | null | undefined }>;
}): string {
  const release = `Release: ${opts.tag}${opts.name ? ` (${opts.name})` : ''}\nPrevious release: ${opts.previousTag}`;
  const list = opts.commits
    .slice(0, 200)
    .map((c) => `- ${c.message}${c.author ? ` (@${c.author})` : ''}`)
    .join('\n');
  return `The release:\n${fence('release', release)}\n\nCommit subjects since the previous release (oldest first):\n${fence('commit_subjects', list)}`;
}
