/**
 * Boot-time cleanup of runs a restart interrupted.
 *
 * The control plane is a single instance, so any run still in a non-terminal
 * status at boot was orphaned by the restart or deploy that lost its
 * in-process promise (finish() never ran). Reconciling each one BEFORE the
 * server accepts webhooks means a re-trigger arriving in the boot window cannot
 * coalesce onto a run that is about to be terminated.
 */
import { isActive } from '../domain/types.ts';
import type { GatewayTokenStore, InstallationClients, RunRecord, RunStore } from '../ports/index.ts';
import { logger } from '../shared/log.ts';

const reconcileLog = logger('reconcile');

export interface ReconcileDeps {
  store: RunStore;
  gatewayTokens: GatewayTokenStore;
  /** repo id -> "owner/repo", to find the run's progress comment. */
  repoNames: Map<string, string>;
  github: InstallationClients;
  log?: (m: string) => void;
  logError?: (m: string) => void;
}

/**
 * Terminate every run left in an active status. For each: stamp it 'error'
 * (which frees the one-active-run index so the issue can be re-triggered),
 * revoke any still-valid runner token, and best-effort update the stuck
 * "quellbot is working..." comment with an honest failure. Every GitHub call
 * is guarded, and it is a no-op on an empty store.
 */
export async function reconcileInterruptedRuns(deps: ReconcileDeps): Promise<void> {
  const log = deps.log ?? reconcileLog.info;
  const logError = deps.logError ?? reconcileLog.error;
  const { store, gatewayTokens, repoNames, github: clients } = deps;
  let runs: RunRecord[];
  try {
    runs = (await store.listRuns(500)).filter((r) => isActive(r.status));
  } catch (err) {
    logError(`could not list runs: ${(err as Error).message}`);
    return;
  }
  if (!runs.length) return;
  log(`terminating ${runs.length} interrupted run(s) from before this boot`);
  for (const r of runs) {
    try {
      await store.transitionRun(r.id, 'error', { errorCode: 'interrupted' });
    } catch (err) {
      logError(`transition ${r.id} failed: ${(err as Error).message}`);
    }
    // Stop any orphaned runner still spending against a valid run token.
    await gatewayTokens.revoke(r.id).catch(() => {});
    // Best-effort honest comment on the run's progress comment.
    if (clients.configured && r.progressCommentId) {
      const full = repoNames.get(String(r.repoId));
      const slash = full ? full.indexOf('/') : -1;
      if (full && slash > 0) {
        const owner = full.slice(0, slash);
        const repo = full.slice(slash + 1);
        try {
          const { github } = await clients.forRepo(Number(r.installationId), owner, repo);
          await github
            .upsertProgressComment(r.repoId, r.issueNumber, r.progressCommentId, {
              status: 'error',
              costCents: r.costCents,
              failure: {
                reason: 'interrupted',
                detail: 'This run was interrupted by a restart/deploy and did not finish. Re-trigger to try again.',
              },
            })
            .catch(() => {});
        } catch (err) {
          logError(`comment for ${r.id} failed: ${(err as Error).message}`);
        }
      }
    }
  }
}
