/**
 * Everything a prompt run (review, reply, CI triage, release notes, labels)
 * needs, on whichever lane the repo or account selected: the credential, the
 * model, the repo's conventions, and a `run` bound to that lane on the
 * resolved runner (with codex effort baked in). Callers stay lane-agnostic:
 * they just pass `ctx.run`.
 */
import type { LaneId } from '../../lanes/index.ts';
import { defaultModel } from '../../lanes/model-catalog.ts';
import type { EngineCred, EngineRun, RepoGitHub } from '../../ports/index.ts';
import { resolveFreshCodexCredential } from '../../tenant/codex-refresh.ts';
import { logger } from '../../shared/log.ts';
import { resolveRunCredential } from '../../tenant/credentials.ts';
import { loadConventions } from './conventions.ts';
import type { FeatureDeps } from './deps.ts';
import { alertingRun } from './notify.ts';

const log = logger('engine');

export interface EngineContext {
  cred: EngineCred;
  model: string;
  conventions?: string;
  run: EngineRun;
  lane: LaneId;
}

/** Null means the feature is off for this repo: no credential, or no runner. */
export async function resolveEngine(
  deps: Pick<FeatureDeps, 'tenant' | 'credential' | 'runners' | 'notify'>,
  github: Pick<RepoGitHub, 'getFileText'>,
  accountLogin: string,
  repoFullName: string,
  baseRef?: string,
): Promise<EngineContext | null> {
  const { tenant, credential, runners } = deps;
  const lane = tenant.getLane(accountLogin, repoFullName);
  let cred: EngineCred;
  let model: string;
  let effort: string | undefined;
  if (lane === 'codex') {
    // Refresh the rotating ChatGPT chain before the run uses it.
    const r = await resolveFreshCodexCredential(tenant, accountLogin);
    if (r.status !== 'ok') {
      const why = r.status === 'rejected' ? `codex credential rejected by OpenAI (${r.detail})` : 'no codex credential connected';
      log.info(`${repoFullName} on codex lane but ${why}; skipping`);
      return null;
    }
    const c = r.cred;
    cred = { kind: c.kind, secret: c.secret };
    model = tenant.resolveLaneModel(accountLogin, repoFullName, 'codex'); // '' = let codex pick
    effort = tenant.resolveCodexEffort(accountLogin, repoFullName);
  } else {
    const resolved = resolveRunCredential(tenant, credential, accountLogin, repoFullName);
    const runCred = resolved ? resolved.provider : credential;
    const secret = runCred.isConfigured() ? runCred.secret() : null;
    if (!secret) return null;
    cred = { kind: runCred.kind(), secret };
    model = tenant.resolveLaneModel(accountLogin, repoFullName, 'claude', defaultModel('claude'));
  }
  const conventions = await loadConventions(github, baseRef);
  // Invariant 8: no runner means the feature is OFF for this account, never
  // that the model runs here instead.
  const onRunner = runners.promptRun(accountLogin, repoFullName, lane);
  if (!onRunner) {
    // Loud on purpose: a feature that is silently off has to be visible in the
    // logs to be fixed.
    const why = runners.offReason(accountLogin, repoFullName) ?? 'no runner';
    log.warn(`features off: account=@${accountLogin} repo=${repoFullName} lane=${lane} reason=${why}`);
    return null;
  }
  // A rejected credential or a rate limit the sandbox reports raises its alert.
  const alerting = alertingRun(onRunner, deps.notify, accountLogin, repoFullName);
  const run: EngineRun = (c, m, sys, usr, opts) => alerting(c, m, sys, usr, { ...opts, ...(effort ? { effort } : {}) });
  return { cred, model, run, lane, ...(conventions ? { conventions } : {}) };
}
