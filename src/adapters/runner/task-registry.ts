/**
 * The in-flight tasks a runner sandbox fetches and answers.
 *
 * A prompt run registers its task here, starts a sandbox, and waits. The
 * sandbox fetches the prompt from the task callback and posts the answer to
 * the result callback (see `http/routes/runner-callbacks.ts`); the credential
 * goes into the sandbox env, never over a callback. A fix run registers a
 * slot the same way: its sandbox fetches the build prompt from the same task
 * callback and posts the files it changed to the slot.
 *
 * Why in memory is safe: the control plane runs as a single always-on
 * instance, so the sandbox's callback always reaches the instance that is
 * awaiting it. If the instance restarts mid-task the waiter is lost and the
 * call returns null, which every caller already treats as a soft failure.
 */
import { generateToken, timingSafeEqualStr } from '../../shared/crypto.ts';
import type { LaneId } from '../../lanes/index.ts';
import type { FixUpload, SandboxReport } from '../../ports/index.ts';

/**
 * The limits a sandbox enforces on its CLI run. `maxBudgetUsd` is set only
 * where the CLI can stop at it (the claude lane on an API key).
 */
export interface RunnerTaskLimits {
  maxTurns: number;
  maxBudgetUsd?: number;
}

export interface RunnerTaskPayload extends RunnerTaskLimits {
  lane: LaneId;
  model: string;
  effort?: string;
  systemPrompt: string;
  userPrompt: string;
}

/**
 * What a fix sandbox fetches: the rendered build prompt, the model to run it
 * on, its limits, and the repository's own commands from quellbot.yml on the
 * default branch, when it names any: the setup commands run after the clone
 * and before the agent, the test commands again after it.
 */
export interface RunnerFixPayload extends RunnerTaskLimits {
  lane: LaneId;
  model: string;
  effort?: string;
  prompt: string;
  setupCommands?: string[];
  testCommands?: string[];
}

export interface RunnerTaskResult extends SandboxReport {
  text: string;
}

interface Pending<P, R> {
  token: string;
  payload: P;
  settle: (r: R | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Slots a sandbox answers through. Both the id and its token are unguessable;
 * the token gates every read and write, checked in constant time.
 */
class CallbackSlots<P, R> {
  private readonly pending = new Map<string, Pending<P, R>>();

  create(payload: P, timeoutMs: number): { id: string; token: string; wait: Promise<R | null> } {
    const id = generateToken();
    const token = generateToken();
    let settle!: (r: R | null) => void;
    const wait = new Promise<R | null>((resolve) => {
      settle = resolve;
    });
    const timer = setTimeout(() => this.finish(id, null), timeoutMs);
    this.pending.set(id, { token, payload, settle, timer });
    return { id, token, wait };
  }

  payload(id: string, token: string): P | null {
    const t = this.pending.get(id);
    if (!t || !timingSafeEqualStr(token, t.token)) return null;
    return t.payload;
  }

  submit(id: string, token: string, result: R): boolean {
    const t = this.pending.get(id);
    if (!t || !timingSafeEqualStr(token, t.token)) return false;
    this.finish(id, result);
    return true;
  }

  finish(id: string, result: R | null): void {
    const t = this.pending.get(id);
    if (!t) return;
    clearTimeout(t.timer);
    this.pending.delete(id);
    t.settle(result);
  }

  get size(): number {
    return this.pending.size;
  }
}

/** In-memory registry of the prompt tasks and fix results runners are working on. */
export class RunnerTaskRegistry {
  private readonly prompts = new CallbackSlots<RunnerTaskPayload, RunnerTaskResult>();
  private readonly fixes = new CallbackSlots<RunnerFixPayload, FixUpload>();

  /** Register a prompt task; returns its id/token and a promise that settles when the
   * machine POSTs a result (or null on timeout / cancel). */
  create(payload: RunnerTaskPayload, timeoutMs: number): { id: string; token: string; wait: Promise<RunnerTaskResult | null> } {
    return this.prompts.create(payload, timeoutMs);
  }

  /**
   * The machine fetches its task (GET): a prompt run's prompts, or a fix run's
   * build prompt. Returns null on unknown id / bad token.
   */
  fetch(id: string, token: string): RunnerTaskPayload | RunnerFixPayload | null {
    return this.prompts.payload(id, token) ?? this.fixes.payload(id, token);
  }

  /** The machine posts its result (POST). Returns false on unknown id / bad token. */
  submit(id: string, token: string, result: RunnerTaskResult): boolean {
    return this.prompts.submit(id, token, result);
  }

  /** Abandon a prompt task (e.g. dispatch failed); settle its waiter with null. */
  cancel(id: string): void {
    this.prompts.finish(id, null);
  }

  /** Close whichever slot this id names, prompt or fix, with no result: its sandbox may not have its task. */
  refuse(id: string): void {
    this.prompts.finish(id, null);
    this.fixes.finish(id, null);
  }

  /** Register a fix run: its task to fetch, and a slot that settles when the machine posts its files. */
  createFix(payload: RunnerFixPayload, timeoutMs: number): { id: string; token: string; wait: Promise<FixUpload | null> } {
    return this.fixes.create(payload, timeoutMs);
  }

  /** The machine posts the files it changed. Returns false on unknown id / bad token. */
  submitFix(id: string, token: string, upload: FixUpload): boolean {
    return this.fixes.submit(id, token, upload);
  }

  /** Close a fix slot; a waiter that got nothing settles with null. */
  cancelFix(id: string): void {
    this.fixes.finish(id, null);
  }

  /** Number of in-flight tasks and fix slots (for tests / ops). */
  get size(): number {
    return this.prompts.size + this.fixes.size;
  }
}
