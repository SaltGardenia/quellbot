/**
 * The sandbox's egress proxy (sandbox/egress-proxy.ts): what its allowlist
 * matches, how it answers CONNECT and plain http, how GitHub closes once the
 * clone is done, and the firewall rules that make it the only way out.
 */
import { type TestContext, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request, type Server } from 'node:http';
import { type AddressInfo, connect, createServer, type Server as NetServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createEgressProxy,
  isAllowed,
  nftRuleset,
  parseAllowEntry,
  parseAllowlist,
  parseConnectTarget,
  type ProxyOptions,
} from '../sandbox/egress-proxy.ts';

test('egress allowlist: a host matches itself on its port, case and a trailing dot aside', () => {
  const list = parseAllowlist('api.anthropic.com, quellbot:8788');
  assert.ok(isAllowed(list, 'api.anthropic.com', 443));
  assert.ok(isAllowed(list, 'API.Anthropic.com.', 443));
  assert.ok(isAllowed(list, 'quellbot', 8788));
  assert.ok(!isAllowed(list, 'api.anthropic.com', 80), 'another port is another destination');
  assert.ok(!isAllowed(list, 'quellbot', 443));
  assert.ok(!isAllowed(list, 'evil-api.anthropic.com', 443));
  assert.ok(!isAllowed(list, 'api.anthropic.com.evil.example', 443));
  assert.ok(!isAllowed(list, 'anthropic.com', 443));
});

test('egress allowlist: a wildcard covers names under a domain, never the domain itself', () => {
  const list = parseAllowlist('*.pkg.example.com');
  assert.ok(isAllowed(list, 'eu.pkg.example.com', 443));
  assert.ok(isAllowed(list, 'a.b.pkg.example.com', 443));
  assert.ok(!isAllowed(list, 'pkg.example.com', 443));
  assert.ok(!isAllowed(list, 'xpkg.example.com', 443));
});

test('egress allowlist: an address is reachable only when it is listed itself', () => {
  const list = parseAllowlist('api.anthropic.com,172.18.0.1:8788,[fd00::2]:8080');
  assert.ok(isAllowed(list, '172.18.0.1', 8788));
  assert.ok(isAllowed(list, '[fd00::2]', 8080));
  assert.ok(isAllowed(list, 'fd00::2', 8080));
  assert.ok(!isAllowed(list, '160.79.104.10', 443), "naming an allowed host's address does not count");
});

test('egress allowlist: anything malformed is refused outright, not guessed at', () => {
  for (const bad of ['', 'a b', 'host:0', 'host:70000', 'host:x', '*.com', '*', 'http://host', 'host/path', 'fd00::1:80', '-bad.example']) {
    assert.equal(parseAllowEntry(bad), null, bad);
  }
  assert.throws(() => parseAllowlist('api.anthropic.com,not a host'), /not an allowlist entry/);
  assert.deepEqual(parseAllowlist(' , '), [], 'blank items are skipped');
  assert.deepEqual(parseAllowEntry('Registry.npmjs.org'), { host: 'registry.npmjs.org', port: 443, wildcard: false });
});

test('egress: a CONNECT target needs a host and a port', () => {
  assert.deepEqual(parseConnectTarget('api.anthropic.com:443'), { host: 'api.anthropic.com', port: 443 });
  assert.deepEqual(parseConnectTarget('[::1]:8080'), { host: '::1', port: 8080 });
  assert.equal(parseConnectTarget('api.anthropic.com'), null);
  assert.equal(parseConnectTarget('/etc/passwd:1'), null);
});

// --- the proxy, on a real socket -------------------------------------------
//
// Everything here stays on 127.0.0.1: the upstreams listen there and the
// allowlists name that address, so no test needs DNS, IPv6 or the network.
// Refused names (`*.invalid`) are refused before any lookup. Every server and
// socket is closed in t.after, and each test has its own timeout, so a hang
// fails that test instead of stalling the run.

const SOCKET_TEST = { timeout: 15_000 };

/** Listen on 127.0.0.1, and close the server, every connection it holds included, when the test ends. */
async function listening(t: TestContext, server: Server | NetServer): Promise<number> {
  const sockets = new Set<Socket>();
  server.on('connection', (c: Socket) => {
    sockets.add(c);
    c.on('close', () => sockets.delete(c));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    for (const c of sockets) c.destroy();
    server.close();
  });
  return (server.address() as AddressInfo).port;
}

/** A TCP server on 127.0.0.1 that answers "hello " and echoes back what it is sent, counting connections. */
async function upstream(t: TestContext): Promise<{ port: number; connections: () => number }> {
  let n = 0;
  const server = createServer((c) => {
    n++;
    c.on('error', () => {});
    c.write('hello ');
    c.pipe(c);
  });
  const port = await listening(t, server);
  return { port, connections: () => n };
}

async function proxy(t: TestContext, opts: Omit<ProxyOptions, 'log'>): Promise<{ port: number; logs: string[] }> {
  const logs: string[] = [];
  const server = createEgressProxy({ ...opts, log: (l) => logs.push(l) });
  const port = await listening(t, server);
  return { port, logs };
}

/**
 * Send a CONNECT and return the proxy's status line and, when the tunnel
 * opened, what came back through it after sending "ping". Rejects after a
 * few seconds rather than waiting forever.
 */
function connectThrough(t: TestContext, proxyPort: number, target: string): Promise<{ status: string; tunnel: string }> {
  return new Promise((resolve, reject) => {
    const s = connect(proxyPort, '127.0.0.1');
    t.after(() => s.destroy());
    const timer = setTimeout(() => {
      s.destroy();
      reject(new Error(`no answer through the proxy for ${target}`));
    }, 5_000);
    const done = (r: { status: string; tunnel: string }): void => {
      clearTimeout(timer);
      s.destroy();
      resolve(r);
    };
    let buf = '';
    let pinged = false;
    s.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    s.on('close', () => {
      // A refusal closes the connection; whatever arrived is the answer.
      const status = buf.slice(0, Math.max(0, buf.indexOf('\r\n')));
      if (status) done({ status, tunnel: '' });
    });
    s.on('data', (d) => {
      buf += d.toString();
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      const status = buf.slice(0, buf.indexOf('\r\n'));
      if (!status.includes(' 200 ')) return done({ status, tunnel: '' });
      // The status line and the upstream's first bytes can arrive together.
      if (!pinged) {
        pinged = true;
        s.write('ping');
      }
      const rest = buf.slice(end + 4);
      if (rest.includes('hello ') && rest.includes('ping')) done({ status, tunnel: rest });
    });
    s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
  });
}

test('egress proxy: CONNECT to an allowed host opens a tunnel that carries bytes both ways', SOCKET_TEST, async (t) => {
  const up = await upstream(t);
  const p = await proxy(t, { allow: parseAllowlist(`127.0.0.1:${up.port}`) });
  const r = await connectThrough(t, p.port, `127.0.0.1:${up.port}`);
  assert.match(r.status, /^HTTP\/1\.1 200 /);
  assert.equal(r.tunnel, 'hello ping');
  assert.deepEqual(p.logs, [], 'an allowed connection is not logged');
});

test('egress proxy: CONNECT anywhere else is refused before any connection is made, and logged by host only', SOCKET_TEST, async (t) => {
  const up = await upstream(t);
  const p = await proxy(t, { allow: parseAllowlist('api.anthropic.com') });
  assert.match((await connectThrough(t, p.port, `127.0.0.1:${up.port}`)).status, /^HTTP\/1\.1 403 /, 'an address that is not listed');
  assert.match((await connectThrough(t, p.port, 'refused.invalid:443')).status, /^HTTP\/1\.1 403 /, 'a name that is not listed');
  assert.match((await connectThrough(t, p.port, 'api.anthropic.com:22')).status, /^HTTP\/1\.1 403 /, 'the right host on the wrong port');
  assert.match((await connectThrough(t, p.port, 'no-port-here')).status, /^HTTP\/1\.1 400 /);
  assert.equal(up.connections(), 0, 'nothing reached the refused host');
  assert.ok(p.logs.some((l) => l.includes(`refused 127.0.0.1:${up.port}`)));
  assert.ok(p.logs.some((l) => l.includes('refused refused.invalid:443')));
});

test('egress proxy: GitHub is reachable while the sandbox clones, and refused once the clone is done', SOCKET_TEST, async (t) => {
  const up = await upstream(t);
  const dir = mkdtempSync(join(tmpdir(), 'quellbot-egress-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const done = join(dir, 'clone');
  const p = await proxy(t, {
    allow: parseAllowlist('api.anthropic.com'),
    cloneAllow: parseAllowlist(`127.0.0.1:${up.port}`),
    cloneDoneFile: done,
  });
  assert.match((await connectThrough(t, p.port, `127.0.0.1:${up.port}`)).status, / 200 /, 'during the clone');
  writeFileSync(done, 'ok\n');
  assert.match((await connectThrough(t, p.port, `127.0.0.1:${up.port}`)).status, / 403 /, 'once the agent runs');
});

test("egress proxy: while a build's setup commands run, only the registries are reachable", SOCKET_TEST, async (t) => {
  const model = await upstream(t);
  const registry = await upstream(t);
  const github = await upstream(t);
  const dir = mkdtempSync(join(tmpdir(), 'quellbot-egress-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const setup = join(dir, 'setup');
  const p = await proxy(t, {
    allow: parseAllowlist(`127.0.0.1:${model.port},127.0.0.1:${registry.port}`),
    cloneAllow: parseAllowlist(`127.0.0.1:${github.port}`),
    setupAllow: parseAllowlist(`127.0.0.1:${registry.port}`),
    setupFile: setup,
  });
  writeFileSync(setup, '');
  assert.match((await connectThrough(t, p.port, `127.0.0.1:${registry.port}`)).status, / 200 /, 'a registry, during setup');
  assert.match((await connectThrough(t, p.port, `127.0.0.1:${model.port}`)).status, / 403 /, 'the model provider, during setup');
  assert.match((await connectThrough(t, p.port, `127.0.0.1:${github.port}`)).status, / 403 /, 'GitHub, during setup');
  unlinkSync(setup);
  assert.match((await connectThrough(t, p.port, `127.0.0.1:${model.port}`)).status, / 200 /, 'the model provider, once setup is over');
  assert.equal(model.connections(), 1, 'nothing reached the model provider during setup');
});

test('egress proxy: plain http is forwarded to an allowed host, with its body, and refused elsewhere', SOCKET_TEST, async (t) => {
  const seen: Array<{ method: string | undefined; url: string | undefined; body: string; proxyHeader: string | undefined }> = [];
  const app = createHttpServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, body, proxyHeader: req.headers['proxy-connection'] as string | undefined });
      res.writeHead(201, { 'Content-Type': 'text/plain', Connection: 'close' }).end('stored');
    });
  });
  const appPort = await listening(t, app);
  const p = await proxy(t, { allow: parseAllowlist(`127.0.0.1:${appPort}`) });
  // What curl does with http_proxy set: the absolute URL as the request target.
  const send = (url: string, body: string) =>
    new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = request(
        {
          host: '127.0.0.1',
          port: p.port,
          method: 'POST',
          path: url,
          agent: false,
          headers: { 'Proxy-Connection': 'keep-alive', Connection: 'close' },
          timeout: 5_000,
        },
        (res) => {
          let text = '';
          res.on('data', (c) => (text += c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
        },
      );
      req.on('timeout', () => req.destroy(new Error(`no answer through the proxy for ${url}`)));
      req.on('error', reject);
      req.end(body);
    });
  const ok = await send(`http://127.0.0.1:${appPort}/runner/result/abc?token=secret`, '{"text":"hi"}');
  assert.equal(ok.status, 201);
  assert.equal(ok.text, 'stored');
  assert.deepEqual(seen, [{ method: 'POST', url: '/runner/result/abc?token=secret', body: '{"text":"hi"}', proxyHeader: undefined }]);

  const refused = await send('http://refused.invalid/collect', 'stolen');
  assert.equal(refused.status, 403);
  assert.equal(seen.length, 1);
  assert.ok(!p.logs.join('\n').includes('token='), 'a path or query is never logged: it can carry a token');
});

// --- the firewall -----------------------------------------------------------

test('egress firewall: only the proxy user leaves the machine; everyone else gets loopback, exactly, and an immediate refusal', () => {
  const rules = nftRuleset(999);
  assert.match(rules, /type filter hook output priority filter; policy drop;/, 'deny by default');
  const lines = rules.split('\n').map((l) => l.trim());
  const accepts = lines.filter((l) => l.endsWith(' accept'));
  assert.deepEqual(accepts, [
    'meta skuid 999 accept',
    'oifname "lo" ip daddr 127.0.0.1 accept',
    'oifname "lo" ip6 daddr ::1 accept',
    'icmpv6 type { nd-neighbor-solicit, nd-neighbor-advert, nd-router-solicit } accept',
  ]);
  assert.ok(!rules.includes('127.0.0.11') && !rules.includes('dport 53'), 'no DNS for anyone but the proxy, Docker DNS included');
  assert.ok(lines.indexOf('meta l4proto tcp reject with tcp reset') > lines.indexOf('meta skuid 999 accept'));
  assert.ok(rules.includes('table inet '), 'one table for IPv4 and IPv6 alike');
  assert.throws(() => nftRuleset(0), /non-root/);
  assert.throws(() => nftRuleset(Number.NaN), /non-root/);
});
