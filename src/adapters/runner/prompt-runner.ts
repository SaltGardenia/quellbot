/**
 * Relocates non-executing model work (review, CI triage, reply) onto the user's
 * own Fly runner, the way fixes already run (feature 008). A model call becomes:
 * register an in-memory task, boot an ephemeral Fly Machine in "prompt" mode,
 * the machine fetches the prompt over TLS, runs the lane CLI, and POSTs the
 * result (text + the CLI's self-reported cost) back. The credential goes into
 * the machine env, never over the callback, exactly as the fix path does.
 *
 * Why an in-memory registry is safe: the control plane runs a single always-on
 * instance (fly.toml min_machines_running=1, auto_stop_machines="off"), so the
 * machine's callback always reaches the instance that is awaiting it. If the
 * instance restarts mid-task the waiter is lost and the call returns null, which
 * the review/reply/CI paths already treat as a soft failure.
 */
import { generateToken, timingSafeEqualStr } from '../../shared/crypto.ts';
import type { EngineRun, EngineCred, EngineResult } from '../../shared/engine-types.ts';
import type { LaneId } from '../../shared/lane.ts';
import { codexTimeoutMs } from '../../shared/codex-cli.ts';
import { MACHINES_API, ensureFlyApp } from './fly-app.ts';

export interface RunnerTaskPayload {
  lane: LaneId;
  model: string;
  effort?: string;
  systemPrompt: string;
  userPrompt: string;
}

export interface RunnerTaskResult {
  text: string;
  costUsd?: number;
  usage?: { inputTokens: number; outputTokens: number };
}

interface Pending {
  token: string;
  payload: RunnerTaskPayload;
  settle: (r: RunnerTaskResult | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * In-memory registry of in-flight runner prompt tasks. Both the task id and its
 * token are unguessable; the token gates both fetch (read the prompt) and submit
 * (write the result), checked in constant time.
 */
export class RunnerTaskRegistry {
  private readonly tasks = new Map<string, Pending>();

  /** Register a task; returns its id/token and a promise that settles when the
   * machine POSTs a result (or null on timeout / cancel). */
  create(payload: RunnerTaskPayload, timeoutMs: number): { id: string; token: string; wait: Promise<RunnerTaskResult | null> } {
    const id = generateToken();
    const token = generateToken();
    let settle!: (r: RunnerTaskResult | null) => void;
    const wait = new Promise<RunnerTaskResult | null>((resolve) => { settle = resolve; });
    const timer = setTimeout(() => this.finish(id, null), timeoutMs);
    this.tasks.set(id, { token, payload, settle, timer });
    return { id, token, wait };
  }

  /** The machine fetches its prompt (GET). Returns null on unknown id / bad token. */
  fetch(id: string, token: string): RunnerTaskPayload | null {
    const t = this.tasks.get(id);
    if (!t || !timingSafeEqualStr(token, t.token)) return null;
    return t.payload;
  }

  /** The machine posts its result (POST). Returns false on unknown id / bad token. */
  submit(id: string, token: string, result: RunnerTaskResult): boolean {
    const t = this.tasks.get(id);
    if (!t || !timingSafeEqualStr(token, t.token)) return false;
    this.finish(id, result);
    return true;
  }

  /** Abandon a task (e.g. dispatch failed); settle its waiter with null. */
  cancel(id: string): void {
    this.finish(id, null);
  }

  /** Number of in-flight tasks (for tests / ops). */
  get size(): number {
    return this.tasks.size;
  }

  private finish(id: string, result: RunnerTaskResult | null): void {
    const t = this.tasks.get(id);
    if (!t) return;
    clearTimeout(t.timer);
    this.tasks.delete(id);
    t.settle(result);
  }
}

/** The machine env carrying the lane + credential, matching the fix path's shape. */
function modelAuthEnv(lane: LaneId, cred: EngineCred): Record<string, string> {
  if (lane === 'codex') return { LANE: 'codex', CODEX_AUTH_KIND: cred.kind, CODEX_AUTH_SECRET: cred.secret };
  return cred.kind === 'anthropic_api_key'
    ? { LANE: 'claude', ANTHROPIC_API_KEY: cred.secret }
    : { LANE: 'claude', CLAUDE_CODE_OAUTH_TOKEN: cred.secret };
}

export interface FlyPromptConfig {
  flyApiToken: string;
  app: string;
  image: string;
  publicUrl: string;
  guest?: { cpu_kind: string; cpus: number; memory_mb: number };
  extraEnv?: Record<string, string>;
  /** Machine-state poll interval while awaiting the callback (default 4000ms). */
  pollIntervalMs?: number;
  /**
   * Feature 009: mint a writeback URL for a rotating ChatGPT chain. A prompt run
   * can outlive its access token, and a rotation that dies with the machine
   * leaves the stored refresh token spent (the NEXT run then latches and forces
   * a reconnect). Returns null when the credential does not rotate.
   */
  codexWritebackUrl?: (cred: EngineCred) => string | null;
  /**
   * Feature 005: clone a repository into the machine before running the prompt,
   * so a planning run can actually read the code.
   *
   * Without it a "plan" is written from the issue text alone, which produces
   * exactly the plausible, non-specific plan the feature exists to avoid. The
   * clone token is the installation token, already scoped to this repo and
   * short-lived.
   */
  repo?: { fullName: string; baseBranch: string; cloneToken: string };
  log?: (m: string) => void;
}

async function flyApi<T>(cfg: FlyPromptConfig, path: string, method: string, body?: unknown): Promise<T> {
  const res = await fetch(`${MACHINES_API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${cfg.flyApiToken}`, 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Fly ${method} ${path} -> ${res.status}: ${text.slice(0, 200)}`);
  return (text ? JSON.parse(text) : {}) as T;
}

/**
 * An {@link EngineRun} (drop-in for `laneRunner(lane)`) that runs each model call
 * on an ephemeral Fly Machine in the user's own app, via the task registry. The
 * lane is fixed per review context; the per-call credential is injected into the
 * machine env. Returns null on any failure so existing null-handling applies.
 */
export function flyPromptEngineRun(registry: RunnerTaskRegistry, cfg: FlyPromptConfig, lane: LaneId): EngineRun {
  const log = cfg.log ?? ((m: string) => console.log(m));
  return async (cred, model, systemPrompt, userPrompt, opts): Promise<EngineResult | null> => {
    // Match the lane's own budget. For codex that follows the effort tier, so a
    // high-effort run is not killed mid-thought by a claude-sized cap.
    const modelTimeout = opts?.timeoutMs ?? (lane === 'codex' ? codexTimeoutMs(opts?.effort) : 280_000);
    const { id, token, wait } = registry.create(
      { lane, model, ...(opts?.effort ? { effort: opts.effort } : {}), systemPrompt, userPrompt },
      modelTimeout + 45_000, // room for machine boot + the callback beyond the model's own budget
    );
    const writeback = cfg.codexWritebackUrl?.(cred) ?? null;
    const env: Record<string, string> = {
      ...(cfg.extraEnv ?? {}),
      // 'plan' is 'prompt' plus a repo checkout: same task fetch, same result
      // callback, same credential handling, with the agent given the code.
      MODE: cfg.repo ? 'plan' : 'prompt',
      ...(cfg.repo ? { REPO: cfg.repo.fullName, BASE_BRANCH: cfg.repo.baseBranch, CLONE_TOKEN: cfg.repo.cloneToken } : {}),
      TASK_URL: `${cfg.publicUrl}/runner/task/${id}?token=${token}`,
      RESULT_URL: `${cfg.publicUrl}/runner/result/${id}?token=${token}`,
      ...modelAuthEnv(lane, cred),
      ...(writeback ? { CODEX_WRITEBACK_URL: writeback } : {}),
    };
    let machineId: string | null = null;
    try {
      // Onboarding is a token only, so the app may not exist yet. The fix runner
      // already did this; without it here, flipping reviews onto the user's
      // machine 404s for anyone who has never run a fix.
      await ensureFlyApp(cfg.flyApiToken, cfg.app, { log });
      const created = await flyApi<{ id: string }>(cfg, `/apps/${cfg.app}/machines`, 'POST', {
        config: {
          image: cfg.image,
          env,
          auto_destroy: true,
          restart: { policy: 'no' },
          guest: cfg.guest ?? { cpu_kind: 'shared', cpus: 1, memory_mb: 1024 },
        },
      });
      machineId = created.id;
    } catch (e) {
      log(`[prompt-runner] machine create failed: ${(e as Error).message.slice(0, 160)}`);
      registry.cancel(id);
      return null;
    }
    // Watch the machine: a stale image, a pull failure, or a crash means the
    // callback never comes, and one review makes several sequential calls, so
    // blocking the full timeout each time would stall for many minutes. Because
    // the machine is auto_destroy, a machine that exits without posting is
    // REMOVED and the state GET then 404s, so a 404 (not a terminal state) is
    // the common failure signal. Require two consecutive 404s so a single
    // replication-lag 404 right after create can't cancel a healthy machine.
    let settled = false;
    const pollMs = cfg.pollIntervalMs ?? 4000;
    void (async () => {
      const stopAt = Date.now() + modelTimeout + 45_000;
      let notFound = 0;
      while (!settled && Date.now() < stopAt) {
        await new Promise((r) => { const t = setTimeout(r, pollMs); (t as { unref?: () => void }).unref?.(); });
        if (settled) return;
        try {
          const res = await fetch(`${MACHINES_API}/apps/${cfg.app}/machines/${machineId}`, {
            headers: { Authorization: `Bearer ${cfg.flyApiToken}` },
          });
          if (res.status === 404 || res.status === 410) {
            if (++notFound >= 2) { registry.cancel(id); return; }
            continue;
          }
          notFound = 0;
          if (res.ok) {
            const m = (await res.json()) as { state?: string };
            if (m.state && ['stopped', 'failed', 'destroyed'].includes(m.state)) { registry.cancel(id); return; }
          }
          // other non-2xx (5xx, rate limit): transient, keep waiting
        } catch { /* network hiccup; keep waiting for the callback */ }
      }
    })();
    const result = await wait; // settles on the machine's callback, machine-stop, or timeout
    settled = true;
    // Best-effort cleanup; auto_destroy handles the normal exit path.
    if (machineId) void flyApi(cfg, `/apps/${cfg.app}/machines/${machineId}?force=true`, 'DELETE').catch(() => {});
    if (!result || !result.text) {
      log(`[prompt-runner] task ${id.slice(0, 8)} returned no result`);
      return null;
    }
    return {
      text: result.text,
      ...(result.usage ? { usage: result.usage } : {}),
      ...(typeof result.costUsd === 'number' ? { costUsd: result.costUsd } : {}),
    };
  };
}
