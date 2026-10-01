/**
 * A fake Docker Engine API on a unix socket in a temp dir: enough of the real
 * API for the Docker runner to create, start, watch, log, kill and remove
 * containers, pull images and create its network. A "container" runs a
 * script given its env, so a test can make it behave like the sandbox
 * entrypoint (call back, print output, hang, fail).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface FakeContainer {
  id: string;
  name: string;
  config: { Image: string; Env: string[]; Labels?: Record<string, string>; User?: string; HostConfig: Record<string, unknown> };
  env: Record<string, string>;
  status: 'created' | 'running' | 'exited';
  exitCode: number | null;
  removed: boolean;
  frames: Buffer[];
  finish(code: number): void;
}

/** What a container does once started: print output, then exit with a code. */
// biome-ignore lint/suspicious/noConfusingVoidType: a script that only prints may return nothing at all
export type ContainerScript = (env: Record<string, string>, c: FakeContainer) => Promise<{ exitCode: number; output?: string } | void>;

export interface RecordedRequest {
  method: string;
  path: string;
  body: string;
}

export class FakeDockerEngine {
  readonly socketPath: string;
  private readonly dir: string;
  private server!: Server;
  requests: RecordedRequest[] = [];
  containers = new Map<string, FakeContainer>();
  images = new Map<string, { User: string }>();
  /** Images a pull can fetch, and the user each runs as. */
  pullable = new Map<string, { User: string }>();
  networks = new Set<string>();
  private next = 1;
  private readonly waiters = new Map<string, Array<(code: number | null) => void>>();
  private readonly logStreams = new Map<string, ServerResponse[]>();

  script: ContainerScript;

  constructor(script: ContainerScript = async () => ({ exitCode: 0 })) {
    this.script = script;
    this.dir = mkdtempSync(join(tmpdir(), 'qbd-'));
    this.socketPath = join(this.dir, 'docker.sock');
  }

  async listen(): Promise<this> {
    this.server = createServer((req, res) => {
      void this.handle(req, res);
    });
    await new Promise<void>((r) => this.server.listen(this.socketPath, r));
    return this;
  }

  close(): void {
    for (const c of this.containers.values()) c.finish(137);
    this.server.closeAllConnections();
    this.server.close();
    rmSync(this.dir, { recursive: true, force: true });
  }

  /** Every request body and path, for checking where a secret went. */
  get transcript(): string {
    return this.requests.map((r) => `${r.method} ${r.path}\n${r.body}`).join('\n');
  }

  /** Add a container that is already there, as a previous run would have left it. */
  seed(labels: Record<string, string>): string {
    const c = this.makeContainer('seeded', { Image: 'x', Env: [], Labels: labels, HostConfig: { AutoRemove: true } });
    c.status = 'running';
    return c.id;
  }

  private makeContainer(name: string, config: FakeContainer['config']): FakeContainer {
    const id = `c${String(this.next++).padStart(11, '0')}`;
    const env = Object.fromEntries(config.Env.map((kv) => [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)]));
    const c: FakeContainer = {
      id,
      name,
      config,
      env,
      status: 'created',
      exitCode: null,
      removed: false,
      frames: [],
      finish: (code) => {
        if (c.status === 'exited' || c.removed) return;
        c.status = 'exited';
        c.exitCode = code;
        for (const res of this.logStreams.get(id) ?? []) res.end();
        this.logStreams.delete(id);
        if (config.HostConfig['AutoRemove']) this.remove(id);
      },
    };
    this.containers.set(id, c);
    return c;
  }

  private remove(id: string): void {
    const c = this.containers.get(id);
    if (!c || c.removed) return;
    c.removed = true;
    this.containers.delete(id);
    for (const w of this.waiters.get(id) ?? []) w(c.exitCode);
    this.waiters.delete(id);
  }

  private output(c: FakeContainer, text: string, stream = 1): void {
    const body = Buffer.from(text, 'utf8');
    const head = Buffer.alloc(8);
    head.writeUInt8(stream, 0);
    head.writeUInt32BE(body.length, 4);
    const frame = Buffer.concat([head, body]);
    c.frames.push(frame);
    for (const res of this.logStreams.get(c.id) ?? []) res.write(frame);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString('utf8');
    const url = new URL(req.url ?? '/', 'http://docker');
    const method = req.method ?? 'GET';
    const path = url.pathname;
    this.requests.push({ method, path: `${path}${url.search}`, body });
    const send = (status: number, value?: unknown): void => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(value === undefined ? '' : JSON.stringify(value));
    };
    const noSuch = (): void => send(404, { message: 'No such container' });
    let m: RegExpExecArray | null;

    if (method === 'GET' && path === '/_ping') {
      res.writeHead(200);
      res.end('OK');
      return;
    }
    if (method === 'GET' && path === '/containers/json') {
      const label = (JSON.parse(url.searchParams.get('filters') ?? '{}') as { label?: string[] }).label?.[0];
      return send(
        200,
        [...this.containers.values()]
          .filter((c) => !label || c.config.Labels?.[label] !== undefined)
          .map((c) => ({ Id: c.id, Labels: c.config.Labels ?? {} })),
      );
    }
    if (method === 'GET' && (m = /^\/networks\/(.+)$/.exec(path))) {
      return this.networks.has(decodeURIComponent(m[1]!)) ? send(200, { Name: m[1] }) : send(404, { message: 'network not found' });
    }
    if (method === 'POST' && path === '/networks/create') {
      const name = (JSON.parse(body) as { Name: string }).Name;
      if (this.networks.has(name)) return send(409, { message: 'already exists' });
      this.networks.add(name);
      return send(201, { Id: `net-${name}` });
    }
    if (method === 'GET' && (m = /^\/images\/(.+)\/json$/.exec(path))) {
      const img = this.images.get(decodeURIComponent(m[1]!));
      return img ? send(200, { Config: { User: img.User } }) : send(404, { message: 'No such image' });
    }
    if (method === 'POST' && path === '/images/create') {
      const tag = url.searchParams.get('tag');
      const ref = `${url.searchParams.get('fromImage')}${tag ? `:${tag}` : ''}`;
      const found = this.pullable.get(ref);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (!found) {
        res.end(`{"status":"Pulling"}\n{"errorDetail":{"message":"not found"},"error":"manifest for ${ref} not found"}\n`);
        return;
      }
      this.images.set(ref, found);
      res.end('{"status":"Pulling"}\n{"status":"Downloaded newer image"}\n');
      return;
    }
    if (method === 'POST' && path === '/containers/create') {
      const config = JSON.parse(body) as FakeContainer['config'];
      if (!this.images.has(config.Image)) return send(404, { message: `No such image: ${config.Image}` });
      const c = this.makeContainer(url.searchParams.get('name') ?? '', config);
      return send(201, { Id: c.id, Warnings: [] });
    }
    if ((m = /^\/containers\/([^/]+)(?:\/(\w+))?$/.exec(path))) {
      const id = m[1]!;
      const action = m[2];
      const c = this.containers.get(id);
      if (method === 'POST' && action === 'start') {
        if (!c) return noSuch();
        c.status = 'running';
        send(204);
        void this.script(c.env, c).then(
          (r) => {
            if (r?.output) this.output(c, r.output);
            c.finish(r ? r.exitCode : 0);
          },
          () => c.finish(1),
        );
        return;
      }
      if (method === 'POST' && action === 'wait') {
        if (!c) return noSuch();
        const list = this.waiters.get(id) ?? [];
        list.push((code) => send(200, { StatusCode: code ?? 0 }));
        this.waiters.set(id, list);
        return;
      }
      if (method === 'POST' && action === 'attach') {
        if (!c) return noSuch();
        res.writeHead(200, { 'Content-Type': 'application/vnd.docker.multiplexed-stream' });
        for (const f of c.frames) res.write(f);
        if (c.status === 'exited') {
          res.end();
          return;
        }
        const list = this.logStreams.get(id) ?? [];
        list.push(res);
        this.logStreams.set(id, list);
        return;
      }
      if (method === 'GET' && action === 'json') {
        if (!c) return noSuch();
        return send(200, { Id: c.id, State: { Status: c.status, Running: c.status === 'running', ExitCode: c.exitCode ?? 0 } });
      }
      if (method === 'POST' && action === 'kill') {
        if (!c) return noSuch();
        c.finish(137);
        return send(204);
      }
      if (method === 'DELETE' && !action) {
        if (!c) return noSuch();
        c.finish(137);
        this.remove(id);
        return send(204);
      }
    }
    send(404, { message: `fake engine: no route for ${method} ${path}` });
  }
}
