/**
 * What the control plane says on the issue before any machine exists.
 *
 * Both of these are the difference between quellbot looking broken and looking
 * busy, and both used to be missing: an accepted trigger said nothing until a
 * Fly machine had been created and booted, and a trigger absorbed by the
 * active-run index said nothing at all. People re-triggered into the silence,
 * which is how one run came to look like two racing.
 *
 * Each takes only the calls it makes, so it can be tested on its own.
 */
import type { GitHubClient, RepoGitHub, RunStore } from '../../ports/index.ts';
import { logger } from '../../shared/log.ts';
import { renderComment } from '../shared/comment.ts';

const log = logger('build');

/**
 * Post the queued state and remember which comment it is.
 *
 * Persisting the id is the load-bearing half: `progress()` upserts a single
 * comment keyed by the run's progressCommentId, so the run then EDITS this
 * comment instead of opening a second one on the same issue.
 *
 * Returns whether it landed. An issue we cannot comment on is not a reason to
 * refuse the work, so this never throws.
 */
export async function acknowledgeRun(
  github: Pick<GitHubClient, 'upsertProgressComment'>,
  store: Pick<RunStore, 'setProgressComment'>,
  repoId: bigint,
  issueNumber: number,
  runId: string,
): Promise<boolean> {
  try {
    const commentId = await github.upsertProgressComment(repoId, issueNumber, null, { status: 'queued' });
    await store.setProgressComment(runId, commentId);
    return true;
  } catch (e) {
    log.warn('early ack failed', { err: e });
    return false;
  }
}

/**
 * Tell the author their second trigger was absorbed into the run already going.
 *
 * The index that stopped the duplicate is doing the right thing; saying nothing
 * about it is what made that read as a conflict.
 */
export async function replyAlreadyRunning(
  github: Pick<RepoGitHub, 'createIssueComment'>,
  issueNumber: number,
  consoleUrl: string,
): Promise<boolean> {
  try {
    await github.createIssueComment(
      issueNumber,
      renderComment({
        body: `I am already working on this issue, so I did not start a second run. Watch this thread, or follow it in the [console](${consoleUrl}/app/runs).`,
      }),
    );
    return true;
  } catch (e) {
    log.warn('coalesced notice failed', { err: e });
    return false;
  }
}
