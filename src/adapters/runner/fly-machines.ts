/**
 * The Fly.io sandbox backend: one ephemeral Fly Machine per run.
 *
 * This is the only Fly-specific part of running agent work. It creates an
 * `auto_destroy` machine from the sandbox image with the run's env and size,
 * watches it, and destroys it; everything else (what goes in the env, the
 * task and result callbacks, the credential writeback, reading back a fix) is
 * the shared runner protocol in `sandbox-runner.ts`.
 *
 * It uses the Machines REST API directly; flyctl is only needed to build and
 * push the image, never at runtime.
 */
import type { SandboxBackend, SandboxHandle, SandboxSpec, SandboxStatus } from '../../ports/index.ts';
import { logger } from '../../shared/log.ts';
import { ensureFlyApp, flyApi, flyRequest } from './fly-app.ts';

export interface FlySandboxConfig {
  apiToken: string;
  /** The Fly app that hosts the ephemeral sandbox machines. */
  app: string;
  /** Fly org to create the sandbox app in if it is missing (default 'personal'). */
  orgSlug?: string | undefined;
  log?: (msg: string) => void;
}

export class FlyMachinesSandbox implements SandboxBackend {
  readonly name = 'fly-machines';
  readonly description = 'an ephemeral Fly Machine';
  private readonly log: (msg: string) => void;

  private readonly cfg: FlySandboxConfig;

  constructor(cfg: FlySandboxConfig) {
    this.cfg = cfg;
    this.log = cfg.log ?? logger('fly').info;
  }

  async start(spec: SandboxSpec): Promise<SandboxHandle> {
    const { apiToken, app } = this.cfg;
    await ensureFlyApp(apiToken, app, { orgSlug: this.cfg.orgSlug, log: this.log });
    this.log(`creating machine for ${spec.label}`);
    // Nothing to ask for egress: a Machine runs the image as root, in its own
    // VM, so the image's init script installs the firewall and drops to the
    // run user itself, whatever spec.egress says (EGRESS in the env tells it).
    const created = await flyApi<{ id: string }>(apiToken, `/apps/${app}/machines`, 'POST', {
      config: {
        image: spec.image,
        env: spec.env,
        auto_destroy: true,
        restart: { policy: 'no' },
        guest: { cpu_kind: 'shared', cpus: spec.resources.cpus, memory_mb: spec.resources.memoryMb },
      },
    });
    return new FlyMachine(apiToken, app, created.id, this.log);
  }
}

class FlyMachine implements SandboxHandle {
  private readonly token: string;
  private readonly app: string;
  readonly id: string;
  private readonly log: (msg: string) => void;

  constructor(token: string, app: string, id: string, log: (msg: string) => void) {
    this.token = token;
    this.app = app;
    this.id = id;
    this.log = log;
  }

  private get path(): string {
    return `/apps/${this.app}/machines/${this.id}`;
  }

  /** Poll the machine's wait endpoint until it stops or the deadline passes. */
  async waitForExit(deadline: Date): Promise<void> {
    for (;;) {
      if (Date.now() > deadline.getTime()) throw new Error('machine timed out');
      const remaining = Math.min(60, Math.max(1, Math.floor((deadline.getTime() - Date.now()) / 1000)));
      try {
        await flyApi(this.token, `${this.path}/wait?state=stopped&timeout=${remaining}`, 'GET');
        return;
      } catch {
        const m = await flyApi<{ state: string }>(this.token, this.path, 'GET').catch(() => null);
        if (m && (m.state === 'stopped' || m.state === 'destroyed')) return;
        // otherwise loop and wait again until the deadline
      }
    }
  }

  async status(): Promise<SandboxStatus | null> {
    try {
      const res = await flyRequest(this.token, this.path, 'GET');
      // The machine is auto_destroy, so one that exited is removed and reads as 404.
      if (res.status === 404 || res.status === 410) return 'missing';
      if (!res.ok) return null; // 5xx, rate limit: transient
      const m = (await res.json()) as { state?: string };
      return m.state && ['stopped', 'failed', 'destroyed'].includes(m.state) ? 'exited' : 'running';
    } catch {
      return null; // network hiccup
    }
  }

  async destroy(): Promise<void> {
    await flyApi(this.token, `${this.path}?force=true`, 'DELETE').catch(() => {});
    this.log(`destroyed machine ${this.id}`);
  }
}
