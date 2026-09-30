/**
 * Runner selection: where a repository's agent work runs, and the two ways to
 * run it there (a prompt run for plan, review, CI triage, replies and labels;
 * a fix run for a build).
 *
 * The control plane runs no model or CLI compute (Invariant 8). When no runner
 * resolves, the feature is off for that account, and nothing runs here instead.
 */
import { FlyMachinesRunner } from '../../adapters/runner/fly-machines.ts';
import { flyPromptEngineRun, type RunnerTaskRegistry } from '../../adapters/runner/prompt-runner.ts';
import type { DeploymentFly } from '../../config/server-env.ts';
import type { RepoGitHub, RunnerBackend } from '../../ports/index.ts';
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

/**
 * Where a repository's work runs, or why nowhere: the deployment names a
 * backend quellbot does not know, or no Fly runner is connected (or it is
 * missing its app or image).
 */
export type RunnerResolution =
  | { ok: true; fly: FlyRunner }
  | { ok: false; reason: 'unknown_backend' | 'not_connected' };

/** What a fix run needs beyond the runner itself. */
export interface FixRunInput {
  accountLogin: string;
  lane: LaneId;
  effort?: string | undefined;
  cred: EngineCred;
  /** The installation token the machine clones and pushes with. */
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
   * public URL is not https (the machine fetches its prompt and posts its
   * result over it). With `clone`, the machine checks the repository out first
   * so a planning run can read the code.
   */
  promptRun(
    accountLogin: string,
    repoFullName: string,
    lane: LaneId,
    clone?: { fullName: string; baseBranch: string; cloneToken: string },
  ): EngineRun | null;
  /** A fix-run backend on a resolved runner. */
  fixRunner(runner: FlyRunner, input: FixRunInput): RunnerBackend;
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
  const https = /^https:\/\//.test(deps.publicUrl);
  const base = deps.publicUrl.replace(/\/+$/, '');

  /**
   * A slot for a run to return a rotated ChatGPT OAuth chain. A run can
   * outlive its access token, and a rotation that dies with the machine leaves
   * the stored refresh token spent, so the NEXT run would latch and force a
   * reconnect. Only a codex run on a ChatGPT sign-in rotates, and the machine
   * can only reach an https origin.
   */
  function writebackUrl(accountLogin: string, lane: LaneId, cred: EngineCred): string | null {
    if (lane !== 'codex' || cred.kind !== 'chatgpt_token' || !https) return null;
    const wb = deps.codexWriteback.create(accountLogin, cred.secret);
    return `${base}/runner/codex-auth/${wb.id}?token=${wb.token}`;
  }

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
    return { ok: true, fly: { apiToken, app, image } };
  }

  return {
    resolve,

    promptRun(accountLogin, repoFullName, lane, clone) {
      const r = resolve(accountLogin, repoFullName);
      if (!r.ok || !https) return null;
      return flyPromptEngineRun(deps.runnerTasks, {
        flyApiToken: r.fly.apiToken, app: r.fly.app, image: r.fly.image, publicUrl: base,
        ...(clone ? { repo: clone } : {}),
        codexWritebackUrl: (cred) => writebackUrl(accountLogin, lane, cred),
        log,
      }, lane);
    },

    fixRunner(runner, input) {
      const wb = writebackUrl(input.accountLogin, input.lane, input.cred);
      return new FlyMachinesRunner({
        flyApiToken: runner.apiToken, app: runner.app, image: runner.image,
        cloneToken: input.cloneToken,
        modelToken: input.cred.secret,
        modelKind: input.cred.kind,
        ...(input.lane === 'codex' ? { lane: 'codex' as const, ...(input.effort ? { effort: input.effort } : {}) } : {}),
        github: input.github,
        ...(input.extraEnv ? { extraEnv: input.extraEnv } : {}),
        ...(wb ? { codexWritebackUrl: wb } : {}),
      });
    },
  };
}
