/**
 * The runner protocol, written once for every backend.
 *
 * A {@link SandboxRunner} turns a fix or a prompt task into one sandbox start
 * on its {@link SandboxBackend} and owns everything around it that must not
 * differ between Fly and Docker:
 *
 * - the environment the sandbox image reads (see `sandbox/entrypoint.sh`),
 *   with the run inputs set after any per-repository env so a repository's
 *   configured variables can never replace them;
 * - the task: registered here with a short-lived per-run token and fetched by
 *   the sandbox from TASK_URL. A prompt run's task is its prompts, answered to
 *   RESULT_URL; a fix run's is the rendered build prompt, so the sandbox
 *   script carries no prompt text of its own, plus the repository's setup
 *   and test commands from its quellbot.yml;
 * - the fix result: the same slot, which the sandbox posts the files it
 *   changed to (it holds no token that could push them);
 * - the limits the sandbox holds its CLI to: a wall clock for the whole
 *   sandbox (TIME_LIMIT_S), and in the task a turn limit and, where the CLI
 *   can stop at one, a spend limit. The sandbox reports back what the run
 *   cost and why it stopped, if it stopped early;
 * - the codex writeback slot, so a ChatGPT sign-in the run rotates comes back;
 * - what the sandbox may reach on the network (`egress.ts`), also set after
 *   any per-repository env;
 * - watching the sandbox, so one that dies without answering fails fast, and
 *   removing it however the run ended.
 *
 * Secrets travel only in the sandbox env handed to the backend's create call;
 * the task payload a sandbox fetches carries no credential. Untrusted text
 * (the issue, the plan) travels only in the task, never in the env.
 */
import { deploymentDefaults } from '../../config/resolve.ts';
import type {
  FixExit,
  FixTask,
  PromptResult,
  PromptTask,
  Runner,
  RunnerModelAuth,
  SandboxBackend,
  SandboxHandle,
  SandboxResources,
} from '../../ports/index.ts';
import type { CodexWritebackSlots } from '../../server/codex-writeback.ts';
import { codexTimeoutMs } from '../../lanes/codex-cli.ts';
import { logger } from '../../shared/log.ts';
import { DEFAULT_EGRESS, type EgressSettings, egressEnv } from './egress.ts';
import type { RunnerTaskLimits, RunnerTaskRegistry } from './task-registry.ts';

/** One shared vCPU and 1 GB, the size every run has used on Fly. */
export const DEFAULT_SANDBOX_RESOURCES: SandboxResources = { cpus: 1, memoryMb: 1024 };

/** The model budget of a claude prompt run when the caller names none. */
const CLAUDE_PROMPT_TIMEOUT_MS = 280_000;

/** Room for the sandbox to boot and call back, beyond the model's own budget. */
const PROMPT_ALLOWANCE_MS = 45_000;

/** The most turns a review, CI triage, reply or labelling run takes: its prompt holds everything it needs. */
const PROMPT_TURNS = 12;

/** The most turns a planning run takes: it reads the repository first. */
const PLAN_TURNS = 40;

/**
 * The deployment's per-run limits: the most turns a build may take
 * (MAX_MODEL_CALLS_PER_RUN; plans and prompt runs take fewer) and the most a
 * prompt run may spend on an API key (DEFAULT_PER_RUN_CAP_CENTS). A build is
 * held to its own run's budget, which is never more than that.
 */
export interface RunLimits {
  maxTurns: number;
  perRunCapCents: number;
}

/** The limits a deployment gets when it sets none. */
function defaultRunLimits(): RunLimits {
  const d = deploymentDefaults({});
  return { maxTurns: d.maxModelCallsPerRun, perRunCapCents: d.perRunCapCents };
}

/**
 * The limits one run's CLI is held to. Only the claude lane can stop at a
 * spend limit, and only an API key is billed per token; a subscription run is
 * bounded by its turns and its wall clock. The codex CLI has neither a turn
 * nor a spend flag, so the entrypoint holds it to the wall clock.
 */
function taskLimits(auth: Pick<RunnerModelAuth, 'lane' | 'cred'>, maxTurns: number, budgetCents: number): RunnerTaskLimits {
  const metered = auth.lane === 'claude' && auth.cred.kind === 'anthropic_api_key';
  return {
    maxTurns: Math.max(1, Math.floor(maxTurns)),
    ...(metered ? { maxBudgetUsd: Math.max(0.01, budgetCents / 100) } : {}),
  };
}

/** The sandbox's whole-run wall clock, in seconds, for its env. */
const timeLimitEnv = (timeoutMs: number): { TIME_LIMIT_S: string } => ({
  TIME_LIMIT_S: String(Math.max(1, Math.floor(timeoutMs / 1000))),
});

/** The env carrying the lane and the credential, the same for fix and prompt runs. */
export function modelAuthEnv(auth: Pick<RunnerModelAuth, 'lane' | 'cred'>): Record<string, string> {
  const { lane, cred } = auth;
  if (lane === 'codex') return { LANE: 'codex', CODEX_AUTH_KIND: cred.kind, CODEX_AUTH_SECRET: cred.secret };
  return cred.kind === 'anthropic_api_key'
    ? { LANE: 'claude', ANTHROPIC_API_KEY: cred.secret }
    : { LANE: 'claude', CLAUDE_CODE_OAUTH_TOKEN: cred.secret };
}

export interface SandboxRunnerOptions {
  backend: SandboxBackend;
  /** The sandbox image every run starts from. */
  image: string;
  tasks: RunnerTaskRegistry;
  codexWriteback: Pick<CodexWritebackSlots, 'create'>;
  /**
   * The base URL a sandbox reaches the control plane at, or null when there is
   * none it can use. Without one no run can start: a prompt run fetches its
   * prompt and answers over it, and a fix run hands its change back over it.
   */
  callbackBase: string | null;
  resources?: SandboxResources | undefined;
  /** What sandboxes may reach (SANDBOX_EGRESS, SANDBOX_EGRESS_REGISTRIES); locked by default. */
  egress?: EgressSettings | undefined;
  /** How often a prompt run checks its sandbox is still alive (default 4000ms). */
  pollIntervalMs?: number | undefined;
  /** The deployment's per-run limits; the configuration defaults when absent. */
  limits?: RunLimits | undefined;
  log?: ((m: string) => void) | undefined;
}

export class SandboxRunner implements Runner {
  private readonly log: (m: string) => void;
  private readonly base: string | null;

  private readonly opts: SandboxRunnerOptions;
  private readonly limits: RunLimits;

  constructor(opts: SandboxRunnerOptions) {
    this.opts = opts;
    this.log = opts.log ?? logger('runner').info;
    this.base = opts.callbackBase ? opts.callbackBase.replace(/\/+$/, '') : null;
    this.limits = opts.limits ?? defaultRunLimits();
  }

  /**
   * A slot for a run to return a rotated ChatGPT OAuth chain. A run can
   * outlive its access token, and a rotation that dies with the sandbox leaves
   * the stored refresh token spent, so the NEXT run would fail and force a
   * reconnect. Only a codex run on a ChatGPT sign-in rotates.
   */
  private writebackEnv(accountLogin: string, auth: RunnerModelAuth): Record<string, string> {
    if (auth.lane !== 'codex' || auth.cred.kind !== 'chatgpt_token' || !this.base) return {};
    const slot = this.opts.codexWriteback.create(accountLogin, auth.cred.secret);
    return { CODEX_WRITEBACK_URL: `${this.base}/runner/codex-auth/${slot.id}?token=${slot.token}` };
  }

  private get resources(): SandboxResources {
    return this.opts.resources ?? DEFAULT_SANDBOX_RESOURCES;
  }

  private get egress(): EgressSettings {
    return this.opts.egress ?? DEFAULT_EGRESS;
  }

  async startFix(task: FixTask): Promise<FixExit> {
    const { run } = task;
    if (!this.base) return { exited: false, error: 'the sandbox has no callback URL to hand its change back to' };
    const timeoutMs = Math.max(1_000, task.deadline.getTime() - Date.now());
    // The repository's own commands, from quellbot.yml on the default branch.
    const { setupCommands, testCommands } = run.config.verify;
    // The slot outlives the sandbox's own wall clock slightly, so a result
    // posted at the last moment still lands before the slot is closed.
    const slot = this.opts.tasks.createFix(
      {
        lane: task.lane,
        model: run.model,
        ...(task.lane === 'codex' && task.effort ? { effort: task.effort } : {}),
        prompt: task.prompt,
        ...taskLimits(task, this.limits.maxTurns, run.budgetCents),
        ...(setupCommands.length ? { setupCommands: [...setupCommands] } : {}),
        ...(testCommands.length ? { testCommands: [...testCommands] } : {}),
      },
      timeoutMs + PROMPT_ALLOWANCE_MS,
    );
    const runInputs: Record<string, string> = {
      REPO: run.repoFullName,
      BASE_BRANCH: run.baseBranch,
      TASK_URL: `${this.base}/runner/task/${slot.id}?token=${slot.token}`,
      RESULT_URL: `${this.base}/runner/fix/${slot.id}?token=${slot.token}`,
      CLONE_TOKEN: task.cloneToken,
      ...timeLimitEnv(timeoutMs),
      ...modelAuthEnv(task),
      ...this.writebackEnv(task.accountLogin, task),
      // A build clones, and installs what its tests need.
      ...egressEnv(this.egress, { lane: task.lane, credKind: task.cred.kind, callbackBase: this.base, clones: true, installs: true }),
    };
    const extraEnv = task.extraEnv ?? {};
    // The repository's setup and test commands run with none of the run
    // inputs, only a plain environment plus the repository's own variables,
    // less any name a run input took over. This names them for the sandbox,
    // and is always set, so a repository variable cannot name it itself.
    const repoEnvNames = Object.keys(extraEnv).filter((name) => !(name in runInputs) && name !== 'REPO_ENV_NAMES');
    const env: Record<string, string> = {
      // Tenant-supplied env goes FIRST so the fixed run vars always win: a
      // repo's configured env can never overwrite CLONE_TOKEN, REPO,
      // BASE_BRANCH, TASK_URL, RESULT_URL, the model token or the writeback URL.
      ...extraEnv,
      ...runInputs,
      REPO_ENV_NAMES: repoEnvNames.join(','),
    };
    // A start failure throws to the caller, which records the run as failed.
    let sandbox: SandboxHandle;
    try {
      sandbox = await this.opts.backend.start({
        image: this.opts.image,
        env,
        resources: this.resources,
        timeoutMs,
        label: `${run.repoFullName}#${run.issue.number}`,
        egress: this.egress.mode,
      });
    } catch (err) {
      this.opts.tasks.cancelFix(slot.id);
      throw err;
    }
    try {
      await sandbox.waitForExit(task.deadline);
      // The sandbox posts before it exits; a slot still open now got nothing.
      this.opts.tasks.cancelFix(slot.id);
      return { exited: true, upload: await slot.wait };
    } catch (err) {
      this.opts.tasks.cancelFix(slot.id);
      const error = (err as Error).message.slice(0, 200);
      this.log(`${this.opts.backend.name}: ${error}`);
      return { exited: false, error };
    } finally {
      await sandbox.destroy();
    }
  }

  async startPrompt(task: PromptTask): Promise<PromptResult | null> {
    if (!this.base) return null; // the sandbox could not fetch its prompt or answer
    const { tasks, backend } = this.opts;
    // Match the lane's own budget. For codex that follows the effort tier, so a
    // high-effort run is not killed mid-thought by a claude-sized cap.
    const modelTimeout = task.timeoutMs ?? (task.lane === 'codex' ? codexTimeoutMs(task.effort) : CLAUDE_PROMPT_TIMEOUT_MS);
    const budget = modelTimeout + PROMPT_ALLOWANCE_MS;
    const { id, token, wait } = tasks.create(
      {
        lane: task.lane,
        model: task.model,
        ...(task.effort ? { effort: task.effort } : {}),
        systemPrompt: task.systemPrompt,
        userPrompt: task.userPrompt,
        ...taskLimits(task, Math.min(task.repo ? PLAN_TURNS : PROMPT_TURNS, this.limits.maxTurns), this.limits.perRunCapCents),
      },
      budget,
    );
    const env: Record<string, string> = {
      ...(task.extraEnv ?? {}),
      // 'plan' is 'prompt' plus a repo checkout: same task fetch, same result
      // callback, same credential handling, with the agent given the code.
      MODE: task.repo ? 'plan' : 'prompt',
      ...(task.repo ? { REPO: task.repo.fullName, BASE_BRANCH: task.repo.baseBranch, CLONE_TOKEN: task.repo.cloneToken } : {}),
      TASK_URL: `${this.base}/runner/task/${id}?token=${token}`,
      RESULT_URL: `${this.base}/runner/result/${id}?token=${token}`,
      ...timeLimitEnv(budget),
      ...modelAuthEnv(task),
      ...this.writebackEnv(task.accountLogin, task),
      // A plan clones to read the code; no prompt run executes anything, so none installs.
      ...egressEnv(this.egress, {
        lane: task.lane,
        credKind: task.cred.kind,
        callbackBase: this.base,
        clones: Boolean(task.repo),
        installs: false,
      }),
    };
    let sandbox: SandboxHandle;
    try {
      sandbox = await backend.start({
        image: this.opts.image,
        env,
        resources: this.resources,
        timeoutMs: budget,
        label: `prompt task ${id.slice(0, 8)}`,
        egress: this.egress.mode,
      });
    } catch (e) {
      this.log(`${backend.name} sandbox start failed: ${(e as Error).message.slice(0, 160)}`);
      tasks.cancel(id);
      return null;
    }
    const watching = { settled: false };
    void this.watch(sandbox, id, budget, watching);
    const result = await wait; // settles on the sandbox's callback, its exit, or the timeout
    watching.settled = true;
    // Best-effort cleanup; the backend removes a sandbox that exits on its own.
    void sandbox.destroy();
    if (!result || (!result.text && !result.problem)) {
      this.log(`task ${id.slice(0, 8)} returned no result`);
      return null;
    }
    if (result.problem) this.log(`task ${id.slice(0, 8)} stopped early: ${result.problem}`);
    return {
      text: result.text,
      ...(result.usage ? { usage: result.usage } : {}),
      ...(typeof result.costUsd === 'number' ? { costUsd: result.costUsd } : {}),
      ...(result.problem ? { problem: result.problem } : {}),
    };
  }

  /**
   * Watch a prompt run's sandbox. A stale image, a pull failure or a crash
   * means the callback never comes, and one review makes several sequential
   * calls, so waiting out the full timeout each time would stall for many
   * minutes. A sandbox that has exited, or that the backend can no longer
   * find, settles the task with no result. Two consecutive "missing" reads
   * are needed, so a backend that briefly cannot see a sandbox it just created
   * does not cancel a healthy run.
   */
  private async watch(sandbox: SandboxHandle, taskId: string, budget: number, watching: { settled: boolean }): Promise<void> {
    const pollMs = this.opts.pollIntervalMs ?? 4000;
    const stopAt = Date.now() + budget;
    let missing = 0;
    while (!watching.settled && Date.now() < stopAt) {
      await new Promise((r) => {
        const t = setTimeout(r, pollMs);
        (t as { unref?: () => void }).unref?.();
      });
      if (watching.settled) return;
      const status = await sandbox.status();
      if (status === 'missing') {
        if (++missing >= 2) {
          this.opts.tasks.cancel(taskId);
          return;
        }
        continue;
      }
      missing = 0;
      if (status === 'exited') {
        this.opts.tasks.cancel(taskId);
        return;
      }
      // running, or unknown this time: keep waiting for the callback
    }
  }
}
