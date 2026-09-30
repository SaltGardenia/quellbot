/**
 * Runner selection: where a repository's agent work runs, and the two ways to
 * run it there (a prompt run for plan, review, CI triage, replies and labels;
 * a fix run for a build).
 *
 * RUNNER_BACKEND picks the backend. Every backend speaks the same runner
 * protocol (`adapters/runner/sandbox-runner.ts`); this file only decides which
 * sandbox backend a run starts on and with what settings.
 *
 * The control plane runs no model or CLI compute (Invariant 8). When no runner
 * resolves, the feature is off for that account, and nothing runs here instead.
 */
import { SandboxFixBackend } from '../../adapters/runner/fix-backend.ts';
import { FlyMachinesSandbox } from '../../adapters/runner/fly-machines.ts';
import { SandboxRunner } from '../../adapters/runner/sandbox-runner.ts';
import type { RunnerTaskRegistry } from '../../adapters/runner/task-registry.ts';
import type { DeploymentFly } from '../../config/server-env.ts';
import type { RepoGitHub, Runner, RunnerBackend } from '../../ports/index.ts';
import type { CodexWritebackSlots } from '../../server/codex-writeback.ts';
import type { EngineCred, EngineRun } from '../../shared/engine-types.ts';
import type { LaneId } from '../../shared/lane.ts';
import type { TenantStore } from '../../tenant/store.ts';

/** A complete Fly runner: the API token, the sandbox app and its image. */
export interface FlyRunner {
  apiToken: string;
  app: string;
  image: string;
}

/** A runner that resolved: which backend, and its settings. */
export type ResolvedRunner = { ok: true; backend: 'fly-machines'; fly: FlyRunner };

/**
 * Where a repository's work runs, or why nowhere: the deployment names a
 * backend quellbot does not know, or no Fly runner is connected (or it is
 * missing its app or image).
 */
export type RunnerResolution =
  | ResolvedRunner
  | { ok: false; reason: 'unknown_backend' | 'not_connected' };

/** What a fix run needs beyond the runner itself. */
export interface FixRunInput {
  accountLogin: string;
  lane: LaneId;
  effort?: string | undefined;
  cred: EngineCred;
  /** The installation token the sandbox clones and pushes with. */
  cloneToken: string;
  /** The control plane's client, to inspect the branch the runner pushed. */
  github: RepoGitHub;
  /** Per-repo environment from the console. */
  extraEnv?: Record<string, string> | undefined;
}

export interface Runners {
  resolve(accountLogin: string, repoFullName: string): RunnerResolution;
  /**
   * A prompt run on the resolved runner, or null when there is none or the
   * sandbox has no callback URL it can use (it fetches its prompt and posts
   * its result over it). With `clone`, the sandbox checks the repository out
   * first so a planning run can read the code.
   */
  promptRun(
    accountLogin: string,
    repoFullName: string,
    lane: LaneId,
    clone?: { fullName: string; baseBranch: string; cloneToken: string },
  ): EngineRun | null;
  /** A fix-run backend on a resolved runner. */
  fixRunner(runner: ResolvedRunner, input: FixRunInput): RunnerBackend;
}

export interface RunnerDeps {
  tenant: Pick<TenantStore, 'resolveFly'>;
  runnerBackend: string;
  /** The deployment's own runner, open to every account on the instance. */
  deploymentFly: DeploymentFly;
  publicUrl: string;
  runnerTasks: RunnerTaskRegistry;
  codexWriteback: Pick<CodexWritebackSlots, 'create'>;
  log?: (m: string) => void;
}

export function createRunners(deps: RunnerDeps): Runners {
  const log = deps.log ?? ((m: string) => console.log(m));
  // A Fly Machine calls back over the public internet, so only an https
  // public URL will do.
  const flyCallback = /^https:\/\//.test(deps.publicUrl) ? deps.publicUrl : null;

  /**
   * The repo's own Fly runner, then the account's connection, then the
   * deployment's env config. A self-hosted instance serves one team, so the
   * deployment's runner is open to every account on it.
   */
  function resolve(accountLogin: string, repoFullName: string): RunnerResolution {
    if (deps.runnerBackend !== 'fly-machines') return { ok: false, reason: 'unknown_backend' };
    const own = deps.tenant.resolveFly(accountLogin, repoFullName);
    const apiToken = own?.apiToken ?? deps.deploymentFly.apiToken;
    const app = own?.app ?? deps.deploymentFly.app;
    const image = own?.image ?? deps.deploymentFly.image;
    if (!apiToken || !app || !image) return { ok: false, reason: 'not_connected' };
    return { ok: true, backend: 'fly-machines', fly: { apiToken, app, image } };
  }

  /** The protocol runner for a resolved placement, and how a report names it. */
  function runnerFor(placement: ResolvedRunner): { runner: Runner; where: string; canCallBack: boolean } {
    const backend = new FlyMachinesSandbox({ apiToken: placement.fly.apiToken, app: placement.fly.app, log });
    const runner = new SandboxRunner({
      backend,
      image: placement.fly.image,
      tasks: deps.runnerTasks,
      codexWriteback: deps.codexWriteback,
      callbackBase: flyCallback,
      log,
    });
    return { runner, where: backend.description, canCallBack: flyCallback !== null };
  }

  return {
    resolve,

    promptRun(accountLogin, repoFullName, lane, clone) {
      const r = resolve(accountLogin, repoFullName);
      if (!r.ok) return null;
      const { runner, canCallBack } = runnerFor(r);
      if (!canCallBack) return null;
      return (cred, model, systemPrompt, userPrompt, opts) =>
        runner.startPrompt({
          accountLogin, lane, cred, model, systemPrompt, userPrompt,
          ...(opts?.effort ? { effort: opts.effort } : {}),
          ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
          ...(clone ? { repo: clone } : {}),
        });
    },

    fixRunner(placement, input) {
      const { runner, where } = runnerFor(placement);
      return new SandboxFixBackend(runner, {
        accountLogin: input.accountLogin,
        lane: input.lane,
        effort: input.effort,
        cred: input.cred,
        cloneToken: input.cloneToken,
        extraEnv: input.extraEnv,
      }, input.github, where);
    },
  };
}
