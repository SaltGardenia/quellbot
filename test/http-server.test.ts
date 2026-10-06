/**
 * The HTTP edge, driven with real requests against a server on port 0: the
 * webhook route's verify -> de-duplicate -> route -> start order, the runner
 * callbacks, the health check and the canonical-host redirect.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createHttpServer } from '../src/http/server.ts';
import { rateGuard } from '../src/http/rate-limit.ts';
import { githubWebhookRoute } from '../src/http/routes/github-webhook.ts';
import { healthRoute } from '../src/http/routes/health.ts';
import { runnerCallbackRoutes } from '../src/http/routes/runner-callbacks.ts';
import { RunnerTaskRegistry } from '../src/adapters/runner/task-registry.ts';
import { CodexWritebackSlots } from '../src/server/codex-writeback.ts';
import { MemoryRunStore } from '../src/adapters/memory/store.ts';
import { TenantStore } from '../src/tenant/store.ts';
import { MemoryTenantRepository } from '../src/adapters/memory/tenant.ts';
import type { WebhookWork } from '../src/webhooks/route.ts';
import { FixedClock } from './helpers.ts';

const SECRET = 'whsec';
const sign = (body: string): string => 'sha256=' + createHmac('sha256', SECRET).update(body).digest('hex');

async function world(publicUrl = 'http://localhost', tenant = new TenantStore('k')) {
  const store = new MemoryRunStore(new FixedClock(new Date('2026-09-01T00:00:00Z')));
  const started: WebhookWork[] = [];
  const runnerTasks = new RunnerTaskRegistry();
  const codexWriteback = new CodexWritebackSlots();
  const rateLimited = rateGuard();
  const server: Server = createHttpServer({
    publicUrl,
    routes: [
      healthRoute({ dbPing: async () => true, version: 'test', appConfigured: false, credentialConfigured: () => false }),
      githubWebhookRoute({
        secret: SECRET,
        store,
        rateLimited,
        start: (w) => started.push(w),
        servesOwner: async (owner) => owner.toLowerCase() === 'acme',
        routing: { botHandle: 'quellbot', defaultSlugs: ['fix:'], triggers: () => ({ slugs: ['fix:'], slugTriggerEnabled: true }) },
      }),
      ...runnerCallbackRoutes({
        runnerTasks,
        codexWriteback,
        tenant,
        rateLimited,
        log: () => {},
      }),
    ],
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { server, base, store, started, runnerTasks, codexWriteback };
}

function deliver(base: string, body: string, headers: Record<string, string>) {
  return fetch(`${base}/webhooks/github`, { method: 'POST', body, headers: { 'content-type': 'application/json', ...headers } });
}

test('http: a forged webhook is refused before anything is started or claimed', async () => {
  const w = await world();
  try {
    const res = await deliver(w.base, '{"action":"opened"}', {
      'x-hub-signature-256': 'sha256=bad',
      'x-github-event': 'issues',
      'x-github-delivery': 'd1',
    });
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { error: 'bad_signature' });
    assert.equal(w.started.length, 0);
    assert.equal((await w.store.counterSnapshot())['webhook_bad_signature'], 1);
    // The delivery id was never claimed, so a real delivery with it still works.
    assert.equal(await w.store.claimDelivery('d1'), true);
  } finally {
    w.server.close();
  }
});

test('http: a signed delivery is answered 202 and its work started exactly once', async () => {
  const w = await world();
  try {
    const body = JSON.stringify({
      action: 'opened',
      repository: { name: 'app', owner: { login: 'acme' }, id: 1 },
      issue: { number: 4, title: 'fix: crash' },
    });
    const headers = { 'x-hub-signature-256': sign(body), 'x-github-event': 'issues', 'x-github-delivery': 'd2' };
    const first = await deliver(w.base, body, headers);
    assert.equal(first.status, 202);
    assert.deepEqual(await first.json(), { status: 'accepted_for_processing', source: 'slug_pattern' });
    assert.deepEqual(
      w.started.map((s) => s.kind),
      ['issue_labels', 'build'],
    );

    const replay = await deliver(w.base, body, headers);
    assert.deepEqual(await replay.json(), { status: 'duplicate_delivery' });
    assert.equal(w.started.length, 2, 'a replayed delivery starts nothing');
  } finally {
    w.server.close();
  }
});

test('http: a delivery for an account this instance does not serve starts nothing', async () => {
  const w = await world();
  try {
    const body = JSON.stringify({
      action: 'opened',
      installation: { id: 9, account: { login: 'Stranger' } },
      repository: { name: 'app', owner: { login: 'Stranger' }, id: 2 },
      issue: { number: 4, title: 'fix: crash' },
    });
    const res = await deliver(w.base, body, {
      'x-hub-signature-256': sign(body),
      'x-github-event': 'issues',
      'x-github-delivery': 'd-stranger',
    });
    assert.equal(res.status, 202);
    assert.deepEqual(await res.json(), { status: 'ignored_owner' });
    assert.equal(w.started.length, 0);
  } finally {
    w.server.close();
  }
});

test('http: a rotated chain the store cannot keep is refused, and the run may send it again', async () => {
  const repo = new MemoryTenantRepository();
  const tenant = new TenantStore('k', repo);
  await tenant.setCodexCredential('acme', 'chatgpt_token', 'chain-0');
  const w = await world('http://localhost', tenant);
  try {
    const { id, token } = w.codexWriteback.create('acme', 'chain-0');
    const body = JSON.stringify({ codexAuth: { id_token: 'i', access_token: 'a', refresh_token: 'r' } });
    const send = () => fetch(`${w.base}/runner/codex-auth/${id}?token=${token}`, { method: 'POST', body });

    const swap = repo.swapCodexCredential.bind(repo);
    repo.swapCodexCredential = async () => {
      throw new Error('connection refused');
    };
    const refused = await send();
    assert.equal(refused.status, 503);
    assert.equal(tenant.resolveCodexCredential('acme')?.secret, 'chain-0', 'nothing changed');

    repo.swapCodexCredential = swap;
    const stored = await send();
    assert.deepEqual(await stored.json(), { ok: true, changed: true }, 'the slot was kept for the retry');
    assert.match(tenant.resolveCodexCredential('acme')?.secret ?? '', /refresh_token/);
  } finally {
    w.server.close();
  }
});

test('http: a runner fetches its prompt and posts a clamped result with the task token', async () => {
  const w = await world();
  try {
    const { id, token, wait } = w.runnerTasks.create(
      { lane: 'claude', model: 'm', systemPrompt: 's', userPrompt: 'u', maxTurns: 12 },
      5000,
    );
    assert.equal((await fetch(`${w.base}/runner/task/${id}?token=wrong`)).status, 404);
    const task = await fetch(`${w.base}/runner/task/${id}?token=${token}`);
    assert.equal(task.status, 200);
    assert.equal(((await task.json()) as { userPrompt: string }).userPrompt, 'u');

    const posted = await fetch(`${w.base}/runner/result/${id}?token=${token}`, {
      method: 'POST',
      body: JSON.stringify({ text: 'done', costUsd: 1e9 }),
    });
    assert.deepEqual(await posted.json(), { ok: true });
    assert.deepEqual(await wait, { text: 'done', costUsd: 100 });
  } finally {
    w.server.close();
  }
});

test('http: health reports the database and unknown paths are a JSON 404', async () => {
  const w = await world();
  try {
    const h = await fetch(`${w.base}/healthz`);
    assert.equal(h.status, 200);
    assert.deepEqual(await h.json(), { ok: true, service: 'quellbot', version: 'test', db: true, appConfigured: false, credential: false });
    const missing = await fetch(`${w.base}/nope`);
    assert.equal(missing.status, 404);
    assert.deepEqual(await missing.json(), { error: 'not_found' });
    assert.ok(missing.headers.get('x-content-type-options'), 'security headers are set on every response');
  } finally {
    w.server.close();
  }
});

test('http: on https a browser on a stray host is sent to the canonical one, machines are not', async () => {
  const w = await world('https://console.example.com');
  try {
    const page = await fetch(`${w.base}/app?x=1`, { redirect: 'manual' });
    assert.equal(page.status, 301);
    assert.equal(page.headers.get('location'), 'https://console.example.com/app?x=1');
    assert.equal((await fetch(`${w.base}/healthz`, { redirect: 'manual' })).status, 200);
  } finally {
    w.server.close();
  }
});
