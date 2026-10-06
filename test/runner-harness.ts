/**
 * A runner-protocol harness: the real runner callback routes on a port-0
 * server, and a sandbox backend whose "sandbox" is a script that talks to
 * those callbacks the way `sandbox/entrypoint.sh` does. Backends differ only
 * in how they start a sandbox, so the same checks hold for every one of them.
 */
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { RunnerTaskRegistry } from '../src/adapters/runner/task-registry.ts';
import { createHttpServer } from '../src/http/server.ts';
import { rateGuard } from '../src/http/rate-limit.ts';
import { runnerCallbackRoutes } from '../src/http/routes/runner-callbacks.ts';
import type { SandboxBackend, SandboxHandle, SandboxSpec, SandboxStatus } from '../src/ports/index.ts';
import { CodexWritebackSlots } from '../src/server/codex-writeback.ts';
import { TenantStore } from '../src/tenant/store.ts';

export interface CallbackServer {
  base: string;
  runnerTasks: RunnerTaskRegistry;
  codexWriteback: CodexWritebackSlots;
  tenant: TenantStore;
  close(): void;
}

/** The control plane's runner callbacks, listening on 127.0.0.1. */
export async function callbackServer(opts: { requireEgressLock?: boolean; log?: (m: string) => void } = {}): Promise<CallbackServer> {
  const runnerTasks = new RunnerTaskRegistry();
  const codexWriteback = new CodexWritebackSlots();
  const tenant = new TenantStore('k');
  const server: Server = createHttpServer({
    publicUrl: 'http://localhost',
    routes: runnerCallbackRoutes({
      runnerTasks,
      codexWriteback,
      tenant,
      rateLimited: rateGuard(),
      requireEgressLock: opts.requireEgressLock,
      log: opts.log ?? (() => {}),
    }),
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, runnerTasks, codexWriteback, tenant, close: () => server.close() };
}

/** What a scripted sandbox does once started; it sees the spec it was started with. */
export type SandboxScript = (spec: SandboxSpec) => Promise<void>;

/** A sandbox the way entrypoint.sh behaves in prompt mode: fetch the task, post an answer. */
export function answering(text: string, costUsd?: number): SandboxScript {
  return async (spec) => {
    const task = await fetch(spec.env['TASK_URL']!);
    if (!task.ok) throw new Error(`task fetch ${task.status}`);
    await fetch(spec.env['RESULT_URL']!, { method: 'POST', body: JSON.stringify({ text, costUsd: costUsd ?? null }) });
  };
}

/**
 * A sandbox the way entrypoint.sh behaves in fix mode: fetch its task (the
 * build prompt), then post the changed files (or `{ outcome: 'no_fix' }`) to
 * its RESULT_URL. It never pushes anything. `seen` gets the fetched task.
 */
export function handingBack(upload: unknown, seen?: (task: Record<string, unknown>) => void): SandboxScript {
  return async (spec) => {
    const task = await fetch(spec.env['TASK_URL']!);
    if (!task.ok) throw new Error(`task fetch ${task.status}`);
    seen?.((await task.json()) as Record<string, unknown>);
    const res = await fetch(spec.env['RESULT_URL']!, { method: 'POST', body: JSON.stringify(upload) });
    if (!res.ok) throw new Error(`fix upload ${res.status}`);
  };
}

/** One file as the entrypoint describes it in an upload. */
export function uploaded(path: string, text: string, mode = '100644'): { path: string; deleted: false; mode: string; content: string } {
  return { path, deleted: false, mode, content: Buffer.from(text).toString('base64') };
}

/**
 * A backend that runs a script instead of a container. It records every start
 * and every removal, and reports a sandbox as exited once its script ends.
 */
export class ScriptedSandboxBackend implements SandboxBackend {
  readonly name = 'scripted';
  readonly description = 'a scripted test sandbox';
  specs: SandboxSpec[] = [];
  destroyed: string[] = [];
  private readonly script: SandboxScript;
  private readonly opts: { failStart?: boolean; exitStatus?: SandboxStatus; neverExits?: boolean };

  constructor(
    script: SandboxScript = async () => {},
    opts: { failStart?: boolean; exitStatus?: SandboxStatus; neverExits?: boolean } = {},
  ) {
    this.script = script;
    this.opts = opts;
  }

  async start(spec: SandboxSpec): Promise<SandboxHandle> {
    if (this.opts.failStart) throw new Error('image not found');
    this.specs.push(spec);
    const id = `sandbox-${this.specs.length}`;
    let done = false;
    const run = this.script(spec)
      .catch(() => {})
      .finally(() => {
        done = true;
      });
    const backend = this;
    return {
      id,
      async waitForExit(deadline: Date): Promise<void> {
        if (backend.opts.neverExits) {
          await new Promise((r) => setTimeout(r, Math.max(0, deadline.getTime() - Date.now())));
          throw new Error('sandbox timed out');
        }
        await run;
      },
      async status(): Promise<SandboxStatus | null> {
        return done ? (backend.opts.exitStatus ?? 'missing') : 'running';
      },
      async destroy(): Promise<void> {
        backend.destroyed.push(id);
      },
    };
  }
}
