/**
 * The sandbox's egress proxy and firewall rules.
 *
 * A runner holds the model credential and a read-only clone token, and the
 * agent in it reads text anyone can write, so the network is the last line
 * between a prompt-injected agent and an attacker. The init script
 * (`sandbox/init.sh`) locks it down at boot, as root, before anything
 * untrusted runs:
 *
 * - The firewall (`rules`): only this proxy's own user may open connections
 *   off the machine. Every other process, the agent included, can reach
 *   127.0.0.1 and ::1 and nothing else: no DNS, no direct connections.
 * - The proxy (`serve`): listens on 127.0.0.1 and lets a connection through
 *   only to a host on the run's allowlist: GitHub as well until the clone is
 *   done, and only the registries while a build's setup commands run, both
 *   phases marked by files only root can write. HTTPS goes through CONNECT, so the
 *   proxy sees the host name and never the traffic; plain http (a Docker
 *   runner's callback to a server on the same host) is forwarded as is.
 *
 * Matching is on host names, not addresses, so a provider behind a CDN whose
 * addresses change keeps working, and a host that is not on the list cannot
 * be reached by naming one of its addresses.
 *
 * The agent runs as another user without any capability, so it can neither
 * change the rules nor stop or replace the proxy.
 *
 * This file is copied into the sandbox image and run by its Node; it imports
 * nothing outside Node itself.
 */
import { existsSync } from 'node:fs';
import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http';
import { connect, isIP } from 'node:net';
import { resolve } from 'node:path';
import type { Duplex } from 'node:stream';
import { fileURLToPath } from 'node:url';

/** One allowed destination: a host name (or a `*.` suffix) and a port. */
export interface AllowEntry {
  host: string;
  port: number;
  /** `*.example.com`: any name under example.com, not example.com itself. */
  wildcard: boolean;
}

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** A host name in the form the allowlist compares: lower case, no trailing dot, no IPv6 brackets. */
export function normalizeHost(host: string): string {
  let h = host.trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  return h.endsWith('.') ? h.slice(0, -1) : h;
}

function validHostName(host: string): boolean {
  if (isIP(host)) return true;
  if (host.length > 253) return false;
  const labels = host.split('.');
  return labels.length >= 1 && labels.every((l) => LABEL.test(l));
}

/** Split `host:port`, `[v6]:port` or a bare host. Null when it is not one of those. */
function splitHostPort(raw: string): { host: string; port: string | null } | null {
  const v6 = /^\[([^\]]+)\](?::(\d+))?$/.exec(raw);
  if (v6) return { host: v6[1]!, port: v6[2] ?? null };
  const parts = raw.split(':');
  if (parts.length === 1) return { host: raw, port: null };
  if (parts.length === 2) return { host: parts[0]!, port: parts[1]! };
  return null;
}

function parsePort(raw: string): number | null {
  if (!/^\d{1,5}$/.test(raw)) return null;
  const n = Number(raw);
  return n >= 1 && n <= 65535 ? n : null;
}

/** One allowlist entry: `host`, `host:port`, `*.suffix`, `*.suffix:port` or `[v6]:port`. Port 443 when none is named. */
export function parseAllowEntry(raw: string): AllowEntry | null {
  const parts = splitHostPort(raw.trim());
  if (!parts) return null;
  const port = parts.port === null ? 443 : parsePort(parts.port);
  if (port === null) return null;
  let host = normalizeHost(parts.host);
  const wildcard = host.startsWith('*.');
  if (wildcard) host = host.slice(2);
  if (!host || !validHostName(host) || (wildcard && (isIP(host) || !host.includes('.')))) return null;
  return { host, port, wildcard };
}

/**
 * Parse a comma-separated allowlist. Any malformed entry throws: the list
 * comes from the control plane, and a proxy that guessed at it could let
 * through something nobody allowed.
 */
export function parseAllowlist(raw: string | undefined): AllowEntry[] {
  const out: AllowEntry[] = [];
  for (const item of (raw ?? '').split(',')) {
    if (!item.trim()) continue;
    const entry = parseAllowEntry(item);
    if (!entry) throw new Error(`not an allowlist entry: ${JSON.stringify(item.trim().slice(0, 100))}`);
    out.push(entry);
  }
  return out;
}

/** Whether a connection to host:port is on the list. */
export function isAllowed(list: readonly AllowEntry[], host: string, port: number): boolean {
  const h = normalizeHost(host);
  return list.some((e) => e.port === port && (e.wildcard ? h.endsWith(`.${e.host}`) : h === e.host));
}

/** The host and port of a CONNECT request's target (`host:port` or `[v6]:port`); null when it has no valid port. */
export function parseConnectTarget(target: string): { host: string; port: number } | null {
  const parts = splitHostPort(target.trim());
  if (!parts || parts.port === null) return null;
  const port = parsePort(parts.port);
  const host = normalizeHost(parts.host);
  if (port === null || !host || !validHostName(host)) return null;
  return { host, port };
}

/** Headers that belong to one hop and are never forwarded. */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

function forwardable(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  const out: IncomingHttpHeaders = {};
  for (const [k, v] of Object.entries(headers)) if (!HOP_BY_HOP.has(k)) out[k] = v;
  return out;
}

export interface ProxyOptions {
  /** Where the agent's traffic may go for the whole run. */
  allow: readonly AllowEntry[];
  /**
   * Where it may go only until the clone is done: GitHub. Once `cloneDoneFile`
   * exists these entries are refused. Only root can create that file.
   */
  cloneAllow?: readonly AllowEntry[] | undefined;
  cloneDoneFile?: string | undefined;
  /**
   * While `setupFile` exists, the repository's setup commands are running,
   * and only these entries (the registries) are allowed: nothing on `allow`
   * or `cloneAllow`. Only root can create or remove that file.
   */
  setupAllow?: readonly AllowEntry[] | undefined;
  setupFile?: string | undefined;
  /** A line for the sandbox log. Never given a URL path or query, which can carry a token. */
  log?: ((line: string) => void) | undefined;
}

/**
 * The proxy server. Listen on it yourself; the init script uses
 * 127.0.0.1:3128.
 */
export function createEgressProxy(opts: ProxyOptions): Server {
  const log = opts.log ?? (() => {});
  const allowed = (host: string, port: number): boolean => {
    if (opts.setupFile && existsSync(opts.setupFile)) return isAllowed(opts.setupAllow ?? [], host, port);
    if (isAllowed(opts.allow, host, port)) return true;
    if (!opts.cloneAllow?.length || (opts.cloneDoneFile && existsSync(opts.cloneDoneFile))) return false;
    return isAllowed(opts.cloneAllow, host, port);
  };

  // Tunnels and uploads can take as long as the run does; the run's own
  // deadline ends them.
  const server = createServer({ requestTimeout: 0 });

  server.on('connect', (req, client: Duplex, head: Buffer) => {
    const target = parseConnectTarget(req.url ?? '');
    client.on('error', () => {});
    if (!target) {
      client.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }
    const where = `${target.host}:${target.port}`;
    if (!allowed(target.host, target.port)) {
      log(`egress: refused ${where} (not on this run's allowlist)`);
      client.end(
        'HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\nquellbot: egress to this host is not allowed\n',
      );
      return;
    }
    const upstream = connect({ host: target.host, port: target.port });
    upstream.once('connect', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on('error', (e) => {
      if (upstream.connecting) {
        log(`egress: could not reach ${where} (${(e as NodeJS.ErrnoException).code ?? e.message})`);
        client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
      } else client.destroy();
    });
    client.on('close', () => upstream.destroy());
    upstream.on('close', () => client.destroy());
  });

  // Plain http in absolute form: a Docker runner's callbacks to a server on
  // the same host. Anything else is refused.
  server.on('request', (req, res) => {
    let url: URL;
    try {
      url = new URL(req.url ?? '');
    } catch {
      res.writeHead(400, { Connection: 'close' }).end();
      return;
    }
    if (url.protocol !== 'http:') {
      res.writeHead(400, { Connection: 'close' }).end();
      return;
    }
    const port = url.port ? Number(url.port) : 80;
    const host = normalizeHost(url.hostname);
    if (!allowed(host, port)) {
      log(`egress: refused http ${host}:${port} (not on this run's allowlist)`);
      res.writeHead(403, { Connection: 'close', 'Content-Type': 'text/plain' }).end('quellbot: egress to this host is not allowed\n');
      return;
    }
    // A fresh connection per request: callbacks are few, and nothing is left
    // pooled and open once the request is done.
    const upstream = request(
      { host, port, method: req.method, path: `${url.pathname}${url.search}`, headers: forwardable(req.headers), agent: false },
      (up) => {
        res.writeHead(up.statusCode ?? 502, forwardable(up.headers));
        up.pipe(res);
      },
    );
    upstream.on('error', (e) => {
      log(`egress: could not reach ${host}:${port} (${(e as NodeJS.ErrnoException).code ?? e.message})`);
      if (!res.headersSent) res.writeHead(502, { Connection: 'close' }).end();
      else res.destroy();
    });
    req.pipe(upstream);
  });

  return server;
}

/**
 * The nftables ruleset: only `proxyUid` may leave the machine. Everyone else
 * may talk to the loopback addresses (the proxy, and any server a test
 * starts) and nothing else. Docker's embedded DNS listens on 127.0.0.11, so
 * the loopback rule names 127.0.0.1 exactly rather than the whole interface;
 * otherwise the agent could tunnel data out through DNS lookups. IPv6
 * neighbour discovery is kernel traffic with no owner, and the proxy needs
 * it to reach an IPv6 gateway. Everything else is rejected at once rather
 * than dropped, so a blocked tool fails fast instead of hanging.
 */
export function nftRuleset(proxyUid: number): string {
  if (!Number.isInteger(proxyUid) || proxyUid <= 0) throw new Error('the proxy must run as a non-root user');
  return [
    'table inet quellbot_egress {',
    '  chain output {',
    '    type filter hook output priority filter; policy drop;',
    `    meta skuid ${proxyUid} accept`,
    '    oifname "lo" ip daddr 127.0.0.1 accept',
    '    oifname "lo" ip6 daddr ::1 accept',
    '    icmpv6 type { nd-neighbor-solicit, nd-neighbor-advert, nd-router-solicit } accept',
    '    meta l4proto tcp reject with tcp reset',
    '    reject with icmpx type admin-prohibited',
    '  }',
    '}',
    '',
  ].join('\n');
}

/** The port the init script runs the proxy on, on 127.0.0.1. */
export const PROXY_PORT = 3128;

// `node egress-proxy.ts rules <uid>` prints the ruleset; `node egress-proxy.ts
// serve` runs the proxy from EGRESS_ALLOW, EGRESS_CLONE_ALLOW and
// EGRESS_SETUP_ALLOW until the sandbox ends.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, arg] = process.argv.slice(2);
  const say = (line: string): void => void process.stderr.write(`${line}\n`);
  if (cmd === 'rules') {
    process.stdout.write(nftRuleset(Number(arg)));
  } else if (cmd === 'serve') {
    let opts: ProxyOptions;
    try {
      opts = {
        allow: parseAllowlist(process.env['EGRESS_ALLOW']),
        cloneAllow: parseAllowlist(process.env['EGRESS_CLONE_ALLOW']),
        cloneDoneFile: process.env['EGRESS_CLONE_DONE_FILE'] || undefined,
        setupAllow: parseAllowlist(process.env['EGRESS_SETUP_ALLOW']),
        setupFile: process.env['EGRESS_SETUP_FILE'] || undefined,
        log: say,
      };
    } catch (e) {
      say(`egress: ${(e as Error).message}`);
      process.exit(2);
    }
    const server = createEgressProxy(opts);
    server.on('error', (e) => {
      say(`egress: the proxy failed: ${e.message}`);
      process.exit(1);
    });
    server.listen(PROXY_PORT, '127.0.0.1', () =>
      say(`egress: proxy on 127.0.0.1:${PROXY_PORT}, allowing ${[...opts.allow, ...(opts.cloneAllow ?? [])].length} destinations`),
    );
  } else {
    say('usage: egress-proxy.ts rules <uid> | serve');
    process.exit(2);
  }
}
