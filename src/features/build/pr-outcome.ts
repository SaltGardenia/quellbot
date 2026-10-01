/**
 * A pull request was closed or reopened: write that onto the run that opened it.
 *
 * The run's `status` says it ENDED in a pull request, which is true forever and
 * says nothing about whether anyone still has to look at it. This is the half
 * that moves, and keeping it current here is what stops the console asking for
 * a review of something merged days ago.
 *
 * The update is scoped to the delivery's own installation, so a payload naming
 * some other account's repository id matches nothing rather than rewriting
 * their row. Best-effort and never throws: a failed write leaves the row as it
 * is and the console's own re-check picks it up.
 */
import type { Clock, RunStore } from '../../ports/index.ts';
import { logger } from '../../shared/log.ts';
import type { WebhookPayload } from '../../webhooks/payload.ts';
import { routePrOutcome } from '../../webhooks/route.ts';

const log = logger('pr-state');

export async function recordPrOutcome(deps: { store: Pick<RunStore, 'setPrState'>; clock: Clock }, payload: WebhookPayload): Promise<void> {
  const state = routePrOutcome('pull_request', payload);
  const installationId = payload.installation?.id;
  const repoId = payload.repository?.id;
  const prNumber = payload.pull_request?.number ?? payload.number;
  if (!state || !installationId || !repoId || !prNumber) return;
  try {
    await deps.store.setPrState({
      installationId: BigInt(installationId),
      repoId: BigInt(repoId),
      prNumber,
      state,
      at: deps.clock.now(),
    });
  } catch (e) {
    log.warn(`#${prNumber}: ${(e as Error).message}`);
  }
}
