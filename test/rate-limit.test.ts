/**
 * Abuse protection for the control plane. The properties that matter: a flood
 * is actually stopped, an honest caller recovers on its own, one caller cannot
 * starve another, and the limiter itself cannot be turned into the memory leak
 * that takes the process down.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import { RateLimiter, clientIp, LIMITS, fromCloudflare } from '../src/server/rate-limit.ts';
import { readCappedBody, BodyTooLarge } from '../src/server/body.ts';

/** A limiter on a clock the test moves by hand, so no test ever sleeps. */
function atClock() {
  let now = 1_000_000;
  return { limiter: new RateLimiter(() => now), advance: (ms: number) => { now += ms; } };
}

test('rate limit: a burst up to the capacity passes, the next request is refused', () => {
  const { limiter } = atClock();
  for (let i = 0; i < 10; i++) {
    assert.equal(limiter.take('ip1', 10, 1).ok, true, `request ${i + 1} of the burst should pass`);
  }
  const refused = limiter.take('ip1', 10, 1);
  assert.equal(refused.ok, false);
  assert.ok(refused.retryAfterSec >= 1, 'a refused caller is told when to come back');
});

test('rate limit: a refused caller recovers as the bucket refills', () => {
  const { limiter, advance } = atClock();
  for (let i = 0; i < 5; i++) limiter.take('ip1', 5, 1);
  assert.equal(limiter.take('ip1', 5, 1).ok, false);

  advance(1000); // one token per second
  assert.equal(limiter.take('ip1', 5, 1).ok, true);
  assert.equal(limiter.take('ip1', 5, 1).ok, false, 'only the one token had refilled');

  advance(60_000); // long idle: back to a full burst, not more
  for (let i = 0; i < 5; i++) assert.equal(limiter.take('ip1', 5, 1).ok, true);
  assert.equal(limiter.take('ip1', 5, 1).ok, false, 'refill is capped at the capacity');
});

test('rate limit: one caller flooding does not refuse anyone else', () => {
  const { limiter } = atClock();
  for (let i = 0; i < 20; i++) limiter.take('flooder', 5, 1);
  assert.equal(limiter.take('flooder', 5, 1).ok, false);
  assert.equal(limiter.take('bystander', 5, 1).ok, true);
});

test('rate limit: buckets are namespaced, so spending one route does not spend another', () => {
  const { limiter } = atClock();
  for (let i = 0; i < 3; i++) limiter.take('auth:ip1', 3, 1);
  assert.equal(limiter.take('auth:ip1', 3, 1).ok, false);
  assert.equal(limiter.take('connect:ip1', 3, 1).ok, true);
});

test('rate limit: a flood of one-shot callers cannot grow memory without bound', () => {
  const { limiter } = atClock();
  for (let i = 0; i < 25_000; i++) limiter.take(`ip-${i}`, 10, 1);
  assert.ok(limiter.size < 25_000, `idle callers are forgotten (held ${limiter.size})`);
});

test('rate limit: a limited caller survives an ordinary sweep, so eviction is not a reset', () => {
  const { limiter } = atClock();
  // Spend this caller dry, then add enough idle callers to trigger a sweep.
  for (let i = 0; i < 10; i++) limiter.take('victim', 10, 1);
  assert.equal(limiter.take('victim', 10, 1).ok, false);
  for (let i = 0; i < 21_000; i++) limiter.take(`ip-${i}`, 10, 1);
  // The idle ones are forgotten (they are back to full, so indistinguishable
  // from strangers); the drained one is kept.
  assert.equal(limiter.take('victim', 10, 1).ok, false, 'a drained bucket is not swept away');
});

test('rate limit: the map stays bounded even when every caller is drained', () => {
  // The old sweep only dropped buckets with a token left, so an attacker who
  // drained every identity left nothing sweepable and the map grew forever.
  const { limiter } = atClock();
  for (let i = 0; i < 30_000; i++) {
    const k = `drained-${i}`;
    for (let n = 0; n < 3; n++) limiter.take(k, 2, 0.01); // leave each at zero
  }
  assert.ok(limiter.size <= 20_000, `bounded under a drained flood (held ${limiter.size})`);
});

test('rate limit: an idle caller is forgotten once time has refilled it', () => {
  const { limiter, advance } = atClock();
  for (let i = 0; i < 5; i++) limiter.take('quiet', 5, 1);
  advance(60_000); // long enough to be back at full
  for (let i = 0; i < 21_000; i++) limiter.take(`ip-${i}`, 5, 1);
  assert.ok(limiter.size <= 20_000);
});

test('clientIp: the proxy header counts only when a proxy actually sets it', () => {
  const req = (headers: Record<string, string>, remote = '10.0.0.1') =>
    ({ headers, socket: { remoteAddress: remote } }) as unknown as IncomingMessage;

  // Behind the proxy: it sets the header and the client cannot forge it.
  assert.equal(clientIp(req({ 'fly-client-ip': '203.0.113.7' }), true), '203.0.113.7');
  assert.equal(clientIp(req({ 'fly-client-ip': '203.0.113.7', 'x-forwarded-for': '1.2.3.4' }), true), '203.0.113.7');

  // NOT behind it: the header is just another client-supplied string. Honouring
  // it would let one attacker present a fresh identity per request and bypass
  // every limit, including the connect-code and ops-token brute-force guards.
  assert.equal(clientIp(req({ 'fly-client-ip': '203.0.113.7' }), false), '10.0.0.1');

  // X-Forwarded-For is never trusted either way.
  assert.equal(clientIp(req({ 'x-forwarded-for': '1.2.3.4' }), true), '10.0.0.1');
  assert.equal(clientIp(req({}), true), '10.0.0.1');
});

test('limits: the unauthenticated paths that cost an outbound call are the tightest', () => {
  // Sign-in and connect each make upstream calls before anyone is authenticated,
  // so they must not be looser than ordinary signed-in dashboard traffic.
  assert.ok(LIMITS.auth.refillPerSec < LIMITS.app.refillPerSec);
  assert.ok(LIMITS.connect.refillPerSec < LIMITS.app.refillPerSec);
  assert.ok(LIMITS.ops.refillPerSec < LIMITS.app.refillPerSec);
  // GitHub bursts legitimately and forgeries are rejected by signature, so the
  // webhook ceiling is the loosest of all.
  assert.ok(LIMITS.webhook.refillPerSec > LIMITS.app.refillPerSec);
});

/** A request body delivered as a stream of chunks, like the real thing. */
function bodyReq(chunks: string[]): IncomingMessage {
  let destroyed = false;
  const req = {
    headers: {},
    destroy() { destroyed = true; },
    get destroyed() { return destroyed; },
    async *[Symbol.asyncIterator]() {
      for (const c of chunks) {
        if (destroyed) return;
        yield Buffer.from(c);
      }
    },
  };
  return req as unknown as IncomingMessage;
}

test('body cap: a body within the limit is read whole', async () => {
  const body = await readCappedBody(bodyReq(['hello ', 'world']), 100);
  assert.equal(body.toString('utf8'), 'hello world');
});

test('body cap: an oversized body is refused mid-stream, not after buffering it all', async () => {
  // Ten 1KB chunks against a 2KB cap: the reader must give up around the third,
  // not allocate all 10KB and only then complain.
  const req = bodyReq(Array.from({ length: 10 }, () => 'x'.repeat(1024)));
  await assert.rejects(() => readCappedBody(req, 2048), (e: Error) => e instanceof BodyTooLarge);
  assert.equal((req as unknown as { destroyed: boolean }).destroyed, true, 'the socket is torn down, not left to keep receiving');
});

test('clientIp: CF-Connecting-IP counts only with the origin secret, otherwise Fly wins', () => {
  const req = (h: Record<string, string>) => ({ headers: h, socket: { remoteAddress: '10.0.0.1' } } as unknown as IncomingMessage);
  const cf = { 'fly-client-ip': '172.64.0.9', 'cf-connecting-ip': '203.0.113.7' };
  assert.equal(clientIp(req({ ...cf, 'x-origin-secret': 's3cret' }), true, 's3cret'), '203.0.113.7');
  assert.equal(clientIp(req(cf), true, 's3cret'), '172.64.0.9', 'no secret: the edge address, never the forgeable header');
  assert.equal(clientIp(req({ ...cf, 'x-origin-secret': 'wrong!' }), true, 's3cret'), '172.64.0.9');
  assert.equal(clientIp(req({ ...cf, 'x-origin-secret': 's3cret' }), true, ''), '172.64.0.9', 'no Cloudflare configured: header ignored');
  assert.equal(fromCloudflare(req({ 'x-origin-secret': 's3cret' }), 's3cret'), true);
  assert.equal(fromCloudflare(req({}), 's3cret'), false);
});
