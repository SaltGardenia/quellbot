/**
 * Everything a prompt run (review, reply, CI triage, release notes, labels)
 * needs, on whichever lane the repo or account selected: the credential, the
 * model, the repo's conventions, and a `run` bound to that lane on the
 * resolved runner (with codex effort baked in). Callers stay lane-agnostic:
 * they just pass `ctx.run`.
 */
import type { RepoGitHub } from '../../ports/index.ts';
import { loadConventions } from '../../shared/conventions.ts';
import type { EngineCred, EngineRun } from '../../shared/engine-types.ts';
import type { LaneId } from '../../shared/lane.ts';
import { defaultModel } from '../../shared/model-catalog.ts';
import { resolveFreshCodexCredential } from '../../tenant/codex-refresh.ts';
import { resolveRunCredential } from '../../tenant/credentials.ts';
import type { FeatureDeps } from './deps.ts';

export interface EngineContext {
  cred: EngineCred;
  model: string;
  conventions?: string;
  run: EngineRun;
  lane: LaneId;
}

/** Null means the feature is off for this repo: no credential, or no runner. */
export async function resolveEngine(
  deps: Pick<FeatureDeps, 'tenant' | 'credential' | 'runners' | 'config'>,
  github: Pick<RepoGitHub, 'getFileText'>,
  accountLogin: string,
  repoFullName: string,
  baseRef?: string,
): Promise<EngineContext | null> {
  const { tenant, credential, runners } = deps;
  const { runnerBackend } = deps.config;
  const lane = tenant.getLane(accountLogin, repoFullName);
  let cred: EngineCred;
  let model: string;
  let effort: string | undefined;
  if (lane === 'codex') {
    // Refresh the rotating ChatGPT chain before the run uses it.
    const r = await resolveFreshCodexCredential(tenant, accountLogin);
    if (r.status !== 'ok') {
      const why = r.status === 'rejected' ? `codex credential rejected by OpenAI (${r.detail})` : 'no codex credential connected';
      console.log(`[review] ${repoFullName} on codex lane but ${why}; skipping`);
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
    if (runnerBackend === 'fly-machines') console.log(`[review] ${repoFullName} has no Fly runner (or PUBLIC_URL is not https); compute features are off for it`);
    // Loud on purpose: a feature that is silently off has to be visible in the
    // logs to be fixed.
    const why = runnerBackend !== 'fly-machines' ? `runner backend is ${runnerBackend}` : tenant.resolveFly(accountLogin, repoFullName) ? 'runner config incomplete (image or public url)' : 'no Fly runner connected';
    console.error(`[placement] OFF account=@${accountLogin} repo=${repoFullName} lane=${lane} reason=${why}`);
    return null;
  }
  const run: EngineRun = (c, m, sys, usr, opts) => onRunner(c, m, sys, usr, { ...opts, ...(effort ? { effort } : {}) });
  return { cred, model, run, lane, ...(conventions ? { conventions } : {}) };
}
