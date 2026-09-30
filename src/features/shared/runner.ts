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
import { DockerSandbox } from '../../adapters/runner/docker.ts';
import { DockerEngine, dockerEndpoint, dockerUnreachable } from '../../adapters/runner/docker-engine.ts';
import { SandboxFixBackend } from '../../adapters/runner/fix-backend.ts';
import { FlyMachinesSandbox } from '../../adapters/runner/fly-machines.ts';
import { SandboxRunner } from '../../adapters/runner/sandbox-runner.ts';
import type { RunnerTaskRegistry } from '../../adapters/runner/task-registry.ts';
import type { DeploymentFly, DockerRunnerSettings } from '../../config/server-env.ts';
import type { RepoGitHub, RunnerBackend, SandboxBackend, SandboxResources } from '../../ports/index.ts';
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
export type ResolvedRunner =
  | { ok: true; backend: 'fly-machines'; fly: FlyRunner }
  | { ok: true; backend: 'docker'; docker: DockerRunnerSettings };

/**
 * Where a repository's work runs, or why nowhere: the deployment names a
 * backend quellbot does not know, no Fly runner is connected (or it is
 * missing its app or image), or DOCKER_HOST is not an address quellbot can use.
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
  /**
   * Why no prompt run is available for this repository, in words an operator
   * can act on, or null when one is.
   */
  offReason(accountLogin: string, repoFullName: string): string | null;
}

export interface RunnerDeps {
  tenant: Pick<TenantStore, 'resolveFly'>;
  runnerBackend: string;
  /** The deployment's own runner, open to every account on the instance. */
  deploymentFly: DeploymentFly;
  /** The Docker runner's settings, used when the backend is `docker`. */
  docker?: DockerRunnerSettings | undefined;
  publicUrl: string;
  /** Where a sandbox reaches the control plane, when not at the public URL. */
  runnerCallbackUrl?: string | undefined;
  runnerTasks: RunnerTaskRegistry;
  codexWriteback: Pick<CodexWritebackSlots, 'create'>;
  log?: (m: string) => void;
}

/**
 * Whether an http callback URL stays on the Docker host: a compose service
 * name, localhost, host.docker.internal, or a private or loopback address.
 * The callback URLs carry per-run tokens, so plain http is only acceptable
 * when the traffic never leaves the machine's own networks.
 */
export function isHostLocalUrl(url: string): boolean {
  let host: string;
  try { host = new URL(url).hostname.toLowerCase(); } catch { return false; }
  if (!host.includes('.') && !host.includes(':')) return true; // a single-label name: a compose service, localhost
  if (host === 'host.docker.internal') return true;
  const v4 = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(host);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  return host === '[::1]' || /^\[f[cd][0-9a-f]{2}:/.test(host);
}

/**
 * The base URL a sandbox on this backend calls back to, or null when it has
 * none it can use. A Fly Machine calls back over the public internet, so only
 * https will do; a Docker container may also use plain http to an address on
 * the same host.
 */
export function callbackBaseFor(backend: 'fly-machines' | 'docker', url: string): string | null {
  if (/^https:\/\//.test(url)) return url;
  return backend === 'docker' && /^http:\/\//.test(url) && isHostLocalUrl(url) ? url : null;
}

export function createRunners(deps: RunnerDeps): Runners {
  const log = deps.log ?? ((m: string) => console.log(m));
  const callbackUrl = deps.runnerCallbackUrl ?? deps.publicUrl;

  // One Engine API client for the instance; a DOCKER_HOST it cannot use turns
  // the Docker runner off (and says so) rather than failing every run.
  let dockerEngine: DockerEngine | null = null;
  if (deps.runnerBackend === 'docker') {
    try {
      dockerEngine = new DockerEngine(dockerEndpoint(deps.docker?.host));
    } catch (e) {
      log(`[runner] ${(e as Error).message}; the Docker runner is off`);
    }
  }

  /**
   * The repo's own Fly runner, then the account's connection, then the
   * deployment's env config. A self-hosted instance serves one team, so the
   * deployment's runner is open to every account on it.
   */
  function resolve(accountLogin: string, repoFullName: string): RunnerResolution {
    if (deps.runnerBackend === 'docker') {
      // The Docker runner is the deployment's own host, the same for every account.
      return dockerEngine && deps.docker ? { ok: true, backend: 'docker', docker: deps.docker } : { ok: false, reason: 'not_connected' };
    }
    if (deps.runnerBackend !== 'fly-machines') return { ok: false, reason: 'unknown_backend' };
    const own = deps.tenant.resolveFly(accountLogin, repoFullName);
    const apiToken = own?.apiToken ?? deps.deploymentFly.apiToken;
    const app = own?.app ?? deps.deploymentFly.app;
    const image = own?.image ?? deps.deploymentFly.image;
    if (!apiToken || !app || !image) return { ok: false, reason: 'not_connected' };
    return { ok: true, backend: 'fly-machines', fly: { apiToken, app, image } };
  }

  /** The sandbox backend and image for a resolved placement. The one place they differ. */
  function sandboxFor(placement: ResolvedRunner): { backend: SandboxBackend; image: string; resources?: SandboxResources } {
    if (placement.backend === 'docker') {
      const d = placement.docker;
      return {
        backend: new DockerSandbox({ engine: dockerEngine!, network: d.network, user: d.user, pidsLimit: d.pidsLimit, streamLogs: d.streamLogs, log }),
        image: d.image,
        resources: { cpus: d.cpus, memoryMb: d.memoryMb },
      };
    }
    return { backend: new FlyMachinesSandbox({ apiToken: placement.fly.apiToken, app: placement.fly.app, log }), image: placement.fly.image };
  }

  /** The protocol runner for a resolved placement, and how a report names it. */
  function runnerFor(placement: ResolvedRunner): { runner: SandboxRunner; where: string; canCallBack: boolean } {
    const { backend, image, resources } = sandboxFor(placement);
    const callbackBase = callbackBaseFor(placement.backend, callbackUrl);
    const runner = new SandboxRunner({
      backend,
      image,
      resources,
      tasks: deps.runnerTasks,
      codexWriteback: deps.codexWriteback,
      callbackBase,
      log,
    });
    return { runner, where: backend.description, canCallBack: callbackBase !== null };
  }

  return {
    resolve,

    offReason(accountLogin, repoFullName) {
      const r = resolve(accountLogin, repoFullName);
      if (!r.ok) {
        if (r.reason === 'unknown_backend') return `RUNNER_BACKEND=${deps.runnerBackend} is not a runner quellbot knows`;
        if (deps.runnerBackend === 'docker') return 'the Docker runner is not set up (DOCKER_HOST is not an address quellbot can use)';
        return deps.tenant.resolveFly(accountLogin, repoFullName) ? 'the Fly runner is missing its app or image' : 'no Fly runner connected';
      }
      if (callbackBaseFor(r.backend, callbackUrl)) return null;
      return r.backend === 'docker'
        ? `runner containers cannot call back to ${callbackUrl} (set RUNNER_CALLBACK_URL to https, or to an address on this host)`
        : `Fly Machines cannot call back to ${callbackUrl} (it must be https)`;
    },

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

/**
 * What the boot log says about the Docker runner: where it starts containers,
 * and anything that would keep it from working, loudly, since a feature that
 * is silently off has to be visible to be fixed.
 */
export async function dockerBootReport(cfg: {
  docker: DockerRunnerSettings;
  publicUrl: string;
  runnerCallbackUrl?: string | undefined;
}): Promise<{ info: string[]; problems: string[] }> {
  const d = cfg.docker;
  const callback = cfg.runnerCallbackUrl ?? cfg.publicUrl;
  const info = [`  docker runner: image ${d.image}, network ${d.network}, ${d.cpus} CPU, ${d.memoryMb} MB, callbacks to ${callback}`];
  const problems: string[] = [];
  const unreachable = await dockerUnreachable(d.host);
  if (unreachable) problems.push(`[runner] cannot reach Docker at ${d.host ?? 'the default socket'} (${unreachable}); runs will fail until it is reachable`);
  if (!callbackBaseFor('docker', callback)) {
    problems.push(`[runner] ${callback} is neither https nor an address on this host, so runner containers cannot call back; set RUNNER_CALLBACK_URL (plans, builds, reviews, CI triage and replies are off until then)`);
  }
  return { info, problems };
}
