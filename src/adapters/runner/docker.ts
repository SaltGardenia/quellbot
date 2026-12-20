/**
 * The Docker sandbox backend: one throwaway container per run, started through
 * the Docker Engine API on the host quellbot runs on.
 *
 * This is the only Docker-specific part of running agent work; the task,
 * result and writeback callbacks are the shared runner protocol in
 * `sandbox-runner.ts`. Each container is created from the sandbox image with:
 *
 * - the run's inputs, secrets included, in the Env of the create call only
 *   (never on a command line, never in a label, never logged);
 * - AutoRemove, so it is deleted when it exits;
 * - memory (no swap), CPU and process-count limits;
 * - no host mounts and no privileges for the agent: it runs as a non-root
 *   user with every capability dropped and no-new-privileges set. With egress
 *   locked the container starts as root with the few capabilities the
 *   sandbox's init script needs to install its firewall and drop to that
 *   user (see `sandbox/init.sh`); none of them survive into the agent;
 * - a dedicated bridge network, so it shares no network with unrelated
 *   containers on the host;
 * - a wall-clock limit: a timer kills it at its deadline, and the deadline is
 *   also stamped on the container so a later run reaps it if the control plane
 *   restarted in between.
 *
 * Egress is locked inside the container, the same way as on Fly: a firewall
 * in the container's own network namespace lets only the sandbox's
 * allowlisting proxy out. See docs/deploy/docker.md for the trade-offs.
 */
import { randomBytes } from 'node:crypto';
import type { SandboxBackend, SandboxHandle, SandboxSpec, SandboxStatus } from '../../ports/index.ts';
import { logger } from '../../shared/log.ts';
import { redactString } from '../../shared/redact.ts';
import { DockerApiError, type DockerEngine } from './docker-engine.ts';

/** The label every runner container carries, so quellbot only ever touches its own. */
const RUNNER_LABEL = 'dev.quellbot.runner';
/** When the container must be gone by, in epoch milliseconds. */
const DEADLINE_LABEL = 'dev.quellbot.deadline';
/** Lines of output kept per container, printed when it fails. */
const LOG_TAIL_LINES = 40;

export interface DockerSandboxConfig {
  engine: DockerEngine;
  /** The bridge network runner containers join; created if missing. */
  network: string;
  /** Run as this user instead of the image's own (for example "1001:1001"). */
  user?: string | undefined;
  /** The most processes one container may run. */
  pidsLimit: number;
  /** Stream every line of container output to the log, redacted, instead of only a failed run's tail. */
  streamLogs?: boolean | undefined;
  log?: ((msg: string) => void) | undefined;
}

export class DockerSandbox implements SandboxBackend {
  readonly name = 'docker';
  readonly description = 'a throwaway Docker container';
  private readonly log: (msg: string) => void;

  private readonly cfg: DockerSandboxConfig;

  constructor(cfg: DockerSandboxConfig) {
    this.cfg = cfg;
    this.log = cfg.log ?? logger('docker').info;
  }

  async start(spec: SandboxSpec): Promise<SandboxHandle> {
    const { engine } = this.cfg;
    await this.reapExpired();
    await this.ensureNetwork();
    const imageUser = await this.ensureImage(spec.image);

    const deadline = Date.now() + spec.timeoutMs;
    const name = `quellbot-run-${randomBytes(6).toString('hex')}`;
    this.log(`creating container ${name} for ${spec.label}`);
    const created = await engine.json<{ Id: string }>(
      'POST',
      `/containers/create?name=${name}`,
      containerConfig(spec, this.cfg, deadline, imageUser),
    );
    const container = new DockerContainer(engine, created.Id, name, secretRedactor(spec.env), this.cfg.streamLogs === true, this.log);
    // Attach to its output and its exit before starting it, so even a
    // container that fails at once is seen, output included.
    container.followLogs();
    container.watchExit();
    try {
      await engine.json('POST', `/containers/${created.Id}/start`);
    } catch (e) {
      await container.destroy();
      throw e;
    }
    container.killAt(deadline);
    return container;
  }

  /**
   * Remove runner containers past their deadline. The kill timer lives in this
   * process, so a container started before a restart is caught here instead.
   */
  private async reapExpired(): Promise<void> {
    const filters = encodeURIComponent(JSON.stringify({ label: [RUNNER_LABEL] }));
    const list = await this.cfg.engine
      .json<Array<{ Id: string; Labels?: Record<string, string> }>>('GET', `/containers/json?all=true&filters=${filters}`)
      .catch(() => []);
    const now = Date.now();
    for (const c of list) {
      const due = Number(c.Labels?.[DEADLINE_LABEL]);
      if (Number.isFinite(due) && due < now) {
        await this.cfg.engine.call('DELETE', `/containers/${c.Id}?force=true`).catch(() => {});
        this.log(`removed expired container ${c.Id.slice(0, 12)}`);
      }
    }
  }

  private async ensureNetwork(): Promise<void> {
    const { engine, network } = this.cfg;
    const found = await engine.call('GET', `/networks/${encodeURIComponent(network)}`);
    if (found.status === 200) return;
    try {
      await engine.json('POST', '/networks/create', { Name: network, Driver: 'bridge', Labels: { [RUNNER_LABEL]: 'true' } });
      this.log(`created network ${network}`);
    } catch (e) {
      // Another run created it at the same moment.
      if (!(e instanceof DockerApiError && e.status === 409)) throw e;
    }
  }

  /** Make sure the image is on the host, pulling it once if not. Returns the user it runs as. */
  private async ensureImage(image: string): Promise<string> {
    const { engine } = this.cfg;
    const path = `/images/${imageRef(image)}/json`;
    let res = await engine.call('GET', path);
    if (res.status === 404) {
      this.log(`pulling ${image}`);
      const pulled = await engine.call('POST', `/images/create?${pullQuery(image)}`, undefined, 15 * 60_000);
      const failure = pullError(pulled);
      if (failure) throw new Error(`docker could not pull ${image}: ${failure}`);
      res = await engine.call('GET', path);
    }
    if (res.status !== 200) throw new Error(`docker image ${image} is not available (${res.status})`);
    return (JSON.parse(res.body) as { Config?: { User?: string } }).Config?.User ?? '';
  }
}

/**
 * What the sandbox's init script needs, as root, to lock egress down: install
 * the firewall in the container's own network namespace, and switch users
 * with every capability (the bounding set too) dropped. Changing /work's
 * owner is only needed for a DOCKER_RUNNER_USER other than the image's.
 */
export const EGRESS_SETUP_CAPS = ['NET_ADMIN', 'SETGID', 'SETPCAP', 'SETUID'];

/**
 * The create-container body: the whole security posture of a runner container, in one place.
 * `imageUser` is the user the image names, '' for root.
 */
export function containerConfig(
  spec: SandboxSpec,
  cfg: Pick<DockerSandboxConfig, 'network' | 'user' | 'pidsLimit'>,
  deadline: number,
  imageUser = '',
): Record<string, unknown> {
  const memory = Math.round(spec.resources.memoryMb * 1024 * 1024);
  const locked = spec.egress === 'locked';
  // Locked: start as root for the init script, which drops to the run user
  // (DOCKER_RUNNER_USER, else the image's runner) before anything untrusted
  // runs. Open: start as that user directly, with nothing to drop.
  const user = locked ? '0:0' : (cfg.user ?? (isRootUser(imageUser) ? 'runner' : undefined));
  const env = { ...spec.env, ...(locked && cfg.user ? { SANDBOX_USER: cfg.user } : {}) };
  return {
    Image: spec.image,
    Env: Object.entries(env).map(([k, v]) => `${k}=${v}`),
    Labels: { [RUNNER_LABEL]: 'true', [DEADLINE_LABEL]: String(deadline) },
    ...(user ? { User: user } : {}),
    HostConfig: {
      AutoRemove: true,
      NetworkMode: cfg.network,
      Memory: memory,
      MemorySwap: memory, // equal to Memory: no swap on top
      NanoCpus: Math.round(spec.resources.cpus * 1e9),
      PidsLimit: cfg.pidsLimit,
      Privileged: false,
      CapDrop: ['ALL'],
      ...(locked ? { CapAdd: [...EGRESS_SETUP_CAPS, ...(cfg.user ? ['CHOWN'] : [])] } : {}),
      SecurityOpt: ['no-new-privileges:true'],
      Binds: [],
      Mounts: [],
      // A tiny init reaps the CLIs' child processes and passes on signals.
      Init: true,
      // Lets RUNNER_CALLBACK_URL name host.docker.internal on Linux as it does
      // on Docker Desktop, when the control plane runs on the host itself.
      ExtraHosts: ['host.docker.internal:host-gateway'],
    },
  };
}

class DockerContainer implements SandboxHandle {
  private exit: Promise<number | null> | null = null;
  private exitCode: number | null | undefined = undefined;
  private logsDone: Promise<void> = Promise.resolve();
  private readonly tail: string[] = [];
  private partial = '';
  private killTimer: ReturnType<typeof setTimeout> | null = null;
  /** Stopped at its deadline. */
  private killed = false;
  /** Removed by the runner once it had what it needed, so a kill exit status is expected. */
  private removedByRunner = false;

  private readonly engine: DockerEngine;
  readonly id: string;
  private readonly name: string;
  private readonly redact: (s: string) => string;
  private readonly streamLogs: boolean;
  private readonly log: (msg: string) => void;

  constructor(
    engine: DockerEngine,
    id: string,
    name: string,
    redact: (s: string) => string,
    streamLogs: boolean,
    log: (msg: string) => void,
  ) {
    this.engine = engine;
    this.id = id;
    this.name = name;
    this.redact = redact;
    this.streamLogs = streamLogs;
    this.log = log;
  }

  /** Wait on the daemon for the container to be removed; resolves with its exit code, or null if unknown. */
  watchExit(): void {
    this.exit = this.engine
      .json<{ StatusCode?: number }>('POST', `/containers/${this.id}/wait?condition=removed`)
      .then((r) => (typeof r.StatusCode === 'number' ? r.StatusCode : null))
      .catch(() => null) // already gone, or the daemon dropped the connection: it is not running
      .then(async (code) => {
        this.exitCode = code;
        if (this.killTimer) clearTimeout(this.killTimer);
        await this.logsDone;
        this.flushPartial();
        const failed = this.killed || (code !== 0 && !this.removedByRunner);
        if (!this.streamLogs && failed && this.tail.length) {
          this.log(
            `${this.name} ${this.killed ? 'was stopped at its deadline' : `exited with ${code ?? 'an unknown status'}`}; last output:`,
          );
          for (const line of this.tail) this.log(`${this.name}: ${line}`);
        }
        return code;
      });
  }

  /**
   * Follow the container's output, redacted: streamed, or kept as a tail for a
   * failure. Attaching (rather than reading logs) works before the container
   * starts, so nothing it prints is missed.
   */
  followLogs(): void {
    const frames = new FrameReader((text) => this.onText(text));
    this.logsDone = this.engine
      .stream('POST', `/containers/${this.id}/attach?stream=true&stdout=true&stderr=true`, (c) => frames.push(c))
      .then(
        () => {},
        () => {},
      );
  }

  /** Kill the container at its deadline, whether or not anyone is still waiting on it. */
  killAt(deadline: number): void {
    this.killTimer = setTimeout(
      () => {
        this.killed = true;
        this.log(`${this.name} reached its deadline; killing it`);
        void this.remove();
      },
      Math.max(0, deadline - Date.now()),
    );
    (this.killTimer as { unref?: () => void }).unref?.();
  }

  private onText(text: string): void {
    const lines = (this.partial + text).split('\n');
    this.partial = lines.pop() ?? '';
    for (const line of lines) this.addLine(line);
  }

  private flushPartial(): void {
    if (this.partial) this.addLine(this.partial);
    this.partial = '';
  }

  private addLine(raw: string): void {
    const line = this.redact(raw.replace(/\r$/, ''));
    if (this.streamLogs) {
      this.log(`${this.name}: ${line}`);
      return;
    }
    this.tail.push(line);
    if (this.tail.length > LOG_TAIL_LINES) this.tail.shift();
  }

  async waitForExit(deadline: Date): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), Math.max(0, deadline.getTime() - Date.now()));
    });
    try {
      const r = await Promise.race([this.exit ?? Promise.resolve(null), timedOut]);
      if (r === 'timeout') throw new Error('container timed out');
    } finally {
      clearTimeout(timer);
    }
  }

  async status(): Promise<SandboxStatus | null> {
    if (this.exitCode !== undefined) return 'exited';
    try {
      const res = await this.engine.call('GET', `/containers/${this.id}/json`);
      if (res.status === 404) return 'missing'; // AutoRemove deleted it on exit
      if (res.status !== 200) return null;
      const state = (JSON.parse(res.body) as { State?: { Status?: string } }).State?.Status;
      return state === 'created' || state === 'running' || state === 'restarting' ? 'running' : 'exited';
    } catch {
      return null;
    }
  }

  async destroy(): Promise<void> {
    if (!this.killed) this.removedByRunner = true;
    await this.remove();
  }

  private async remove(): Promise<void> {
    if (this.killTimer) clearTimeout(this.killTimer);
    // 404: already removed. 409: removal already in progress. Both are fine.
    const res = await this.engine.call('DELETE', `/containers/${this.id}?force=true`).catch(() => null);
    if (res && res.status >= 200 && res.status < 300) this.log(`removed container ${this.name}`);
  }
}

/**
 * Reads the Engine API's log stream. Without a TTY, stdout and stderr arrive
 * as frames: one byte for the stream, three zero bytes, a big-endian length,
 * then that many bytes of output.
 */
class FrameReader {
  private buf = Buffer.alloc(0);
  private readonly onText: (text: string) => void;

  constructor(onText: (text: string) => void) {
    this.onText = onText;
  }

  push(chunk: Buffer): void {
    this.buf = Buffer.concat([this.buf, chunk]);
    while (this.buf.length >= 8) {
      const size = this.buf.readUInt32BE(4);
      if (this.buf.length < 8 + size) return;
      this.onText(this.buf.subarray(8, 8 + size).toString('utf8'));
      this.buf = this.buf.subarray(8 + size);
    }
  }
}

/** Env vars whose values are run inputs, not secrets. Everything else is redacted from logs. */
const NOT_SECRET = new Set(['MODE', 'LANE', 'REPO', 'BASE_BRANCH', 'CODEX_AUTH_KIND']);

/**
 * A redactor for one container's output: the usual secret shapes, any
 * `token=` query value, and the exact value of every secret in its env
 * (including each token inside a ChatGPT sign-in, which is JSON).
 */
export function secretRedactor(env: Record<string, string>): (line: string) => string {
  const secrets = new Set<string>();
  const add = (v: string): void => {
    if (v.length >= 8) secrets.add(v);
  };
  for (const [k, v] of Object.entries(env)) {
    if (NOT_SECRET.has(k)) continue;
    add(v);
    if (v.trim().startsWith('{')) {
      try {
        collectStrings(JSON.parse(v), add);
      } catch {
        /* not JSON */
      }
    }
  }
  const ordered = [...secrets].sort((a, b) => b.length - a.length);
  return (line) => {
    let out = line;
    for (const s of ordered) if (out.includes(s)) out = out.split(s).join('[REDACTED]');
    return redactString(out).replace(/([?&]token=)[^&\s"']+/g, '$1[REDACTED]');
  };
}

function collectStrings(value: unknown, add: (s: string) => void): void {
  if (typeof value === 'string') add(value);
  else if (Array.isArray(value)) for (const v of value) collectStrings(v, add);
  else if (value && typeof value === 'object') for (const v of Object.values(value)) collectStrings(v, add);
}

/** An image reference as a URL path segment. References only use these characters. */
function imageRef(image: string): string {
  if (!/^[A-Za-z0-9._\-/:@]+$/.test(image)) throw new Error(`not an image reference: ${image.slice(0, 80)}`);
  return image;
}

function isRootUser(user: string): boolean {
  const u = user.trim().split(':')[0];
  return !u || u === 'root' || u === '0';
}

/** The pull query for an image reference: a digest as is, otherwise its tag (latest when none). */
export function pullQuery(image: string): string {
  const enc = encodeURIComponent;
  if (image.includes('@')) return `fromImage=${enc(image)}`;
  const slash = image.lastIndexOf('/');
  const colon = image.lastIndexOf(':');
  if (colon > slash) return `fromImage=${enc(image.slice(0, colon))}&tag=${enc(image.slice(colon + 1))}`;
  return `fromImage=${enc(image)}&tag=latest`;
}

/** A pull answers 200 and reports failure inside its progress stream. */
function pullError(res: { status: number; body: string }): string | null {
  if (res.status < 200 || res.status >= 300) return `${res.status} ${res.body.slice(0, 200)}`;
  for (const line of res.body.split('\n')) {
    if (!line.includes('"error"')) continue;
    try {
      const e = (JSON.parse(line) as { error?: unknown }).error;
      if (e) return String(e).slice(0, 200);
    } catch {
      /* partial line */
    }
  }
  return null;
}
