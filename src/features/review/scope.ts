/**
 * What a re-review after a push looks at. Normally only the pushed commits,
 * so a pull request converges instead of collecting fresh nits on code that
 * was already read. But when the branch was rebased onto a newer base branch
 * and force-pushed, or the base branch was merged into it, the range from the
 * old head to the new one also holds commits that landed on the base branch
 * in between: files this pull request never touched. Then the only honest
 * scope is the pull request's own diff (base...head), reviewed in full.
 */
import type { Comparison, PullFile, RepoGitHub } from '../../ports/index.ts';

/** Why a re-review covers the whole pull request rather than the pushed commits. */
export type FullReviewReason = 'rewritten' | 'base-merged';

export type ReReviewScope =
  /** Only the pushed commits, which are all the pull request's own. */
  | { kind: 'delta'; files: PullFile[] }
  /** The pull request's own diff, because the range since the last review is not only its own commits. */
  | { kind: 'full'; reason: FullReviewReason };

/** Whether the compared base is in head's history. */
const isAncestor = (c: Comparison): boolean => c.status === 'ahead' || c.status === 'identical';

/**
 * Decide the scope of a re-review of the push `before` -> `after` on a pull
 * request into `baseRef`. The pushed range is the pull request's own work
 * only when the old head is in the new head's history (no rebase) and the
 * merge base with the current base branch is already in the old head's
 * history (no base-branch commits came in with the push). Throws when GitHub
 * cannot compare the commits; the caller then reviews the whole diff.
 */
export async function reReviewScope(
  github: Pick<RepoGitHub, 'compare'>,
  push: { baseRef: string; before: string; after: string },
): Promise<ReReviewScope> {
  const pushed = await github.compare(push.before, push.after);
  if (!isAncestor(pushed)) return { kind: 'full', reason: 'rewritten' };
  const { mergeBase } = await github.compare(push.baseRef, push.after);
  if (!mergeBase) throw new Error(`no merge base between ${push.baseRef} and ${push.after}`);
  if (!isAncestor(await github.compare(mergeBase, push.before))) return { kind: 'full', reason: 'base-merged' };
  return { kind: 'delta', files: pushed.files };
}
