/**
 * The Fly.io sandbox backend against a stubbed Machines API: what a machine is
 * created with, how a prompt run notices a machine that died, and that a fix
 * run always destroys its machine.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FlyMachinesSandbox } from '../src/adapters/runner/fly-machines.ts';
import { SandboxRunner } from '../src/adapters/runner/sandbox-runner.ts';
import { RunnerTaskRegistry } from '../src/adapters/runner/task-registry.ts';
import { DEFAULT_CONFIG } from '../src/config/schema.ts';
import { CodexWritebackSlots } from '../src/server/codex-writeback.ts';

const CRED = { kind: 'claude_oauth_token', secret: 's' };

function flyRunner(reg: RunnerTaskRegistry, pollIntervalMs?: number): SandboxRunner {
  return new SandboxRunner({
    backend: new FlyMachinesSandbox({ apiToken: 't', app: 'a', log: () => {} }),
    image: 'i',
    tasks: reg,
    codexWriteback: new CodexWritebackSlots(),
    callbackBase: 'https://ctrl.example',
    pollIntervalMs,
    log: () => {},
  });
}

function ask(runner: SandboxRunner, timeoutMs: number) {
  return runner.startPrompt({
    accountLogin: 'acme',
    lane: 'claude',
    cred: CRED,
    model: 'claude-sonnet-5',
    systemPrompt: 'sys',
    userPrompt: 'usr',
    timeoutMs,
  });
}

/** Swap global fetch for the test's stub, restoring it afterwards. */
async function withFetch(
  stub: (url: string, opts: { method?: string; body?: string }) => Response | Promise<Response>,
  body: () => Promise<void>,
): Promise<void> {
  const orig = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL, opts?: { method?: string; body?: string }) =>
    stub(String(url), opts ?? {})) as typeof fetch;
  try {
    await body();
  } finally {
    globalThis.fetch = orig;
  }
}

test('fly: machine-create failure returns null and cancels the task', async () => {
  const reg = new RunnerTaskRegistry();
  await withFetch(
    () => new Response('boom', { status: 500 }),
    async () => {
      assert.equal(await ask(flyRunner(reg), 1000), null);
      assert.equal(reg.size, 0); // cancelled, not left dangling
    },
  );
});

test('fly: carries the machine result (text + costUsd) back', async () => {
  const reg = new RunnerTaskRegistry();
  await withFetch(
    (u, opts) => {
      const method = opts.method ?? 'GET';
      if (u.endsWith('/machines') && method === 'POST') {
        // Learn the task id+token from the env we hand the machine, then simulate
        // the machine posting its result a moment later.
        const env = JSON.parse(String(opts.body)).config.env as { TASK_URL: string };
        const m = /\/runner\/task\/([^?]+)\?token=(.+)$/.exec(env.TASK_URL)!;
        setTimeout(() => reg.submit(m[1]!, m[2]!, { text: 'the review', costUsd: 0.05 }), 5);
        return new Response(JSON.stringify({ id: 'm1' }), { status: 200 });
      }
      if (u.includes('/machines/m1') && method === 'GET') return new Response(JSON.stringify({ state: 'started' }), { status: 200 });
      return new Response('{}', { status: 200 }); // app lookup, DELETE cleanup
    },
    async () => {
      const r = await ask(flyRunner(reg), 2000);
      assert.equal(r?.text, 'the review');
      assert.equal(r?.costUsd, 0.05);
      assert.equal(reg.size, 0);
    },
  );
});

test('fly: a machine that dies without posting fails fast (404 watchdog)', async () => {
  const reg = new RunnerTaskRegistry();
  await withFetch(
    (u, opts) => {
      const method = opts.method ?? 'GET';
      if (u.endsWith('/machines') && method === 'POST') return new Response(JSON.stringify({ id: 'm1' }), { status: 200 });
      if (u.includes('/machines/m1') && method === 'GET') return new Response('not found', { status: 404 }); // auto_destroyed, gone
      return new Response('{}', { status: 200 });
    },
    async () => {
      // Fast poll so two consecutive 404s (the cancel threshold) happen quickly,
      // well before the 60s model timeout. No result is ever submitted.
      const started = Date.now();
      assert.equal(await ask(flyRunner(reg, 10), 60_000), null);
      assert.ok(Date.now() - started < 5_000, 'watchdog should cancel well before the model timeout');
      assert.equal(reg.size, 0);
    },
  );
});

test('fly: a single (replication-lag) 404 does not cancel a healthy machine', async () => {
  const reg = new RunnerTaskRegistry();
  let gets = 0;
  await withFetch(
    (u, opts) => {
      const method = opts.method ?? 'GET';
      if (u.endsWith('/machines') && method === 'POST') {
        const env = JSON.parse(String(opts.body)).config.env as { TASK_URL: string };
        const m = /\/runner\/task\/([^?]+)\?token=(.+)$/.exec(env.TASK_URL)!;
        setTimeout(() => reg.submit(m[1]!, m[2]!, { text: 'ok', costUsd: 0.01 }), 60); // after a couple polls
        return new Response(JSON.stringify({ id: 'm1' }), { status: 200 });
      }
      if (u.includes('/machines/m1') && method === 'GET') {
        // First GET 404s (post-create lag); subsequent GETs are healthy.
        return ++gets === 1 ? new Response('nf', { status: 404 }) : new Response(JSON.stringify({ state: 'started' }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    },
    async () => {
      const r = await ask(flyRunner(reg, 10), 60_000);
      assert.equal(r?.text, 'ok'); // a lone 404 must not cancel; the later submit still lands
    },
  );
});

test('fly: a fix run creates an auto-destroy machine sized for the run, waits, then destroys it', async () => {
  const calls: Array<{
    method: string;
    url: string;
    body?: { config: { image: string; env: Record<string, string>; auto_destroy: boolean; restart: unknown; guest: unknown } };
  }> = [];
  await withFetch(
    (u, opts) => {
      const method = opts.method ?? 'GET';
      calls.push({ method, url: u, ...(opts.body ? { body: JSON.parse(opts.body) } : {}) });
      if (u.endsWith('/machines') && method === 'POST') return new Response(JSON.stringify({ id: 'm1' }), { status: 200 });
      return new Response('{}', { status: 200 }); // app lookup, wait, DELETE
    },
    async () => {
      const exit = await flyRunner(new RunnerTaskRegistry()).startFix({
        accountLogin: 'acme',
        lane: 'claude',
        cred: CRED,
        cloneToken: 'ghs_clone',
        deadline: new Date(Date.now() + 5_000),
        run: {
          runId: 'r1',
          repoFullName: 'acme/app',
          baseBranch: 'main',
          baseSha: 'b',
          issue: { number: 7, title: 't', body: null },
          guidance: null,
          config: DEFAULT_CONFIG,
          model: 'claude-sonnet-5',
        },
      });
      assert.deepEqual(exit, { exited: true });
    },
  );
  const create = calls.find((c) => c.method === 'POST' && c.url.endsWith('/apps/a/machines'))!;
  assert.equal(create.body!.config.image, 'i');
  assert.equal(create.body!.config.auto_destroy, true);
  assert.deepEqual(create.body!.config.restart, { policy: 'no' });
  assert.deepEqual(create.body!.config.guest, { cpu_kind: 'shared', cpus: 1, memory_mb: 1024 });
  assert.equal(create.body!.config.env['CLONE_TOKEN'], 'ghs_clone');
  assert.equal(create.body!.config.env['RESULT_BRANCH'], 'quellbot/issue-7');
  assert.ok(calls.some((c) => c.method === 'GET' && c.url.includes('/machines/m1/wait?state=stopped')));
  assert.ok(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/machines/m1?force=true')));
});
