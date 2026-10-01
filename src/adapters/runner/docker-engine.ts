/**
 * A small Docker Engine API client over `node:http`: the handful of calls the
 * Docker runner makes, and no dependency.
 *
 * It speaks to the daemon on a unix socket (`/var/run/docker.sock` unless
 * DOCKER_HOST says otherwise) or on a plain `tcp://` address. TLS to a remote
 * daemon is not supported; run quellbot on the Docker host instead.
 *
 * Paths are unversioned, so the daemon answers in its own current API version.
 */
import { request, type IncomingMessage } from 'node:http';

export type DockerEndpoint = { socketPath: string } | { host: string; port: number };

export const DEFAULT_DOCKER_SOCKET = '/var/run/docker.sock';

/** Where the daemon listens, from a DOCKER_HOST value. Throws on an address it cannot use. */
export function dockerEndpoint(dockerHost: string | undefined): DockerEndpoint {
  const v = dockerHost?.trim();
  if (!v) return { socketPath: DEFAULT_DOCKER_SOCKET };
  if (v.startsWith('unix://')) return { socketPath: v.slice('unix://'.length) };
  if (v.startsWith('/')) return { socketPath: v };
  const m = /^(?:tcp|http):\/\/([^:/]+)(?::(\d+))?\/?$/.exec(v);
  if (m) return { host: m[1]!, port: Number(m[2] ?? 2375) };
  throw new Error(`DOCKER_HOST=${v} is not a unix:// or tcp:// address`);
}

/** A non-2xx answer from the daemon. `status` lets callers treat 404 or 409 as expected. */
export class DockerApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface DockerResponse {
  status: number;
  body: string;
}

export class DockerEngine {
  private readonly endpoint: DockerEndpoint;

  constructor(endpoint: DockerEndpoint) {
    this.endpoint = endpoint;
  }

  /** Open a request and hand back the response as it starts arriving. */
  private open(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<IncomingMessage> {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = request(
        {
          ...this.endpoint,
          method,
          path,
          headers: {
            Host: 'docker',
            ...(payload !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          },
        },
        resolve,
      );
      req.on('error', reject);
      if (timeoutMs !== undefined) {
        const timer = setTimeout(() => req.destroy(new Error(`docker ${method} ${path.split('?')[0]} timed out`)), timeoutMs);
        (timer as { unref?: () => void }).unref?.();
        req.on('close', () => clearTimeout(timer));
      }
      req.end(payload);
    });
  }

  /** One request, read to the end. Never throws on a status; see {@link json}. */
  async call(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<DockerResponse> {
    const res = await this.open(method, path, body, timeoutMs);
    const chunks: Buffer[] = [];
    for await (const c of res) chunks.push(c as Buffer);
    return { status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') };
  }

  /** One request, parsed as JSON; a non-2xx status throws a {@link DockerApiError}. */
  async json<T>(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<T> {
    const res = await this.call(method, path, body, timeoutMs);
    if (res.status < 200 || res.status >= 300) {
      let message = res.body.slice(0, 300);
      try {
        message = String((JSON.parse(res.body) as { message?: unknown }).message ?? message);
      } catch {
        /* not JSON */
      }
      throw new DockerApiError(res.status, `docker ${method} ${path.split('?')[0]} -> ${res.status}: ${message.slice(0, 300)}`);
    }
    return (res.body ? JSON.parse(res.body) : {}) as T;
  }

  /**
   * A streaming request: on a 2xx every chunk goes to `onChunk` until the
   * daemon closes the stream. Resolves with the status.
   */
  async stream(method: string, path: string, onChunk: (chunk: Buffer) => void): Promise<number> {
    const res = await this.open(method, path);
    const status = res.statusCode ?? 0;
    const ok = status >= 200 && status < 300;
    for await (const c of res) if (ok) onChunk(c as Buffer);
    return status;
  }
}

/** Null when the daemon answers a ping, otherwise why it could not be reached. */
export async function dockerUnreachable(dockerHost: string | undefined): Promise<string | null> {
  try {
    const res = await new DockerEngine(dockerEndpoint(dockerHost)).call('GET', '/_ping', undefined, 5_000);
    return res.status === 200 ? null : `the daemon answered ${res.status}`;
  } catch (e) {
    return (e as Error).message;
  }
}
