/**
 * The in-flight prompt tasks a runner sandbox fetches and answers.
 *
 * A prompt run registers its task here, starts a sandbox, and waits. The
 * sandbox fetches the prompt from the task callback and posts the answer to
 * the result callback (see `http/routes/runner-callbacks.ts`); the credential
 * goes into the sandbox env, never over a callback.
 *
 * Why in memory is safe: the control plane runs as a single always-on
 * instance, so the sandbox's callback always reaches the instance that is
 * awaiting it. If the instance restarts mid-task the waiter is lost and the
 * call returns null, which every prompt feature already treats as a soft
 * failure.
 */
import { generateToken, timingSafeEqualStr } from '../../shared/crypto.ts';
import type { LaneId } from '../../lanes/index.ts';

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
    const wait = new Promise<RunnerTaskResult | null>((resolve) => {
      settle = resolve;
    });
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
