/**
 * The control plane's side of the egress lockdown: the allowlist each kind of
 * run is sent, the SANDBOX_EGRESS settings, that a repository's env cannot
 * loosen it, and that a sandbox which did not lock itself down gets no task.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  checkRegistries,
  DEFAULT_EGRESS,
  egressEnv,
  type EgressSettings,
  isEgressHost,
  REGISTRY_PRESETS,
  registryHosts,
} from '../src/adapters/runner/egress.ts';
import { SandboxRunner } from '../src/adapters/runner/sandbox-runner.ts';
import { DEFAULT_CONFIG } from '../src/config/schema.ts';
import { loadServerConfig } from '../src/config/server-env.ts';
import type { FixTask, PromptTask } from '../src/ports/index.ts';
import { isAllowed, parseAllowEntry, parseAllowlist } from '../sandbox/egress-proxy.ts';
import { answering, type CallbackServer, callbackServer, handingBack, ScriptedSandboxBackend } from './runner-harness.ts';

// Fake credentials, put together at run time so the source holds nothing key-shaped.
const fake = (...parts: string[]): string => parts.join('-');
const CLAUDE = { kind: 'claude_oauth_token', secret: fake('sk', 'ant', 'oat01', 'test') };
const CHATGPT = { kind: 'chatgpt_token', secret: JSON.stringify({ tokens: { id_token: 'i', access_token: 'a', refresh_token: 'r' } }) };
const OPENAI = { kind: 'openai_api_key', secret: fake('sk', 'proj', 'test') };
const CLONE_TOKEN = ['ghs', 'test'].join('_');

function runner(cb: CallbackServer, backend: ScriptedSandboxBackend, egress?: EgressSettings): SandboxRunner {
  return new SandboxRunner({
    backend,
    image: 'ghcr.io/example/quellbot-sandbox:test',
    tasks: cb.runnerTasks,
    codexWriteback: cb.codexWriteback,
    callbackBase: cb.base,
    egress,
    pollIntervalMs: 10,
    log: () => {},
  });
}

function prompt(over: Partial<PromptTask> = {}): PromptTask {
  return { accountLogin: 'acme', lane: 'claude', cred: CLAUDE, model: 'm', systemPrompt: 's', userPrompt: 'u', timeoutMs: 5_000, ...over };
}

function fix(over: Partial<FixTask> = {}): FixTask {
  return {
    accountLogin: 'acme',
    lane: 'claude',
    cred: CLAUDE,
    run: {
      runId: 'r1',
      repoFullName: 'acme/app',
      baseBranch: 'main',
      baseSha: 'b',
      issue: { number: 7, title: 't', body: 'b' },
      guidance: null,
      plan: null,
      config: DEFAULT_CONFIG,
      model: 'm',
      budgetCents: 100,
    },
    prompt: 'p',
    cloneToken: CLONE_TOKEN,
    deadline: new Date(Date.now() + 5_000),
    ...over,
  };
}

/** The allowlists a sandbox was started with, as the proxy will read them. */
function lists(env: Record<string, string>) {
  return {
    run: parseAllowlist(env['EGRESS_ALLOW']),
    clone: parseAllowlist(env['EGRESS_CLONE_ALLOW']),
    setup: parseAllowlist(env['EGRESS_SETUP_ALLOW']),
  };
}

test('egress: a build may reach its model, the callback, the registries, and GitHub only to clone', async () => {
  const cb = await callbackServer();
  try {
    const backend = new ScriptedSandboxBackend(handingBack({ outcome: 'no_fix' }));
    await runner(cb, backend).startFix(fix());
    const spec = backend.specs[0]!;
    assert.equal(spec.egress, 'locked');
    assert.equal(spec.env['EGRESS'], 'locked');
    const { run, clone } = lists(spec.env);
    const port = Number(new URL(cb.base).port);
    assert.ok(isAllowed(run, 'api.anthropic.com', 443));
    assert.ok(isAllowed(run, '127.0.0.1', port), 'the callback, on its own port');
    assert.ok(isAllowed(run, 'registry.npmjs.org', 443) && isAllowed(run, 'files.pythonhosted.org', 443));
    assert.ok(isAllowed(run, 'proxy.golang.org', 443) && isAllowed(run, 'static.crates.io', 443));
    assert.ok(!isAllowed(run, 'github.com', 443), 'not while the agent runs');
    assert.ok(!isAllowed(run, 'api.openai.com', 443), 'not the other lane');
    assert.ok(!isAllowed(run, 'example.com', 443));
    assert.deepEqual(clone, [{ host: 'github.com', port: 443, wildcard: false }]);
  } finally {
    cb.close();
  }
});

test("egress: a build's setup commands may reach the registries and nothing else", async () => {
  const cb = await callbackServer();
  try {
    const backend = new ScriptedSandboxBackend(handingBack({ outcome: 'no_fix' }));
    const r = runner(cb, backend);
    await r.startFix(fix());
    const { setup } = lists(backend.specs[0]!.env);
    assert.ok(isAllowed(setup, 'registry.npmjs.org', 443) && isAllowed(setup, 'proxy.golang.org', 443));
    assert.ok(!isAllowed(setup, 'api.anthropic.com', 443), 'not the model provider');
    assert.ok(!isAllowed(setup, '127.0.0.1', Number(new URL(cb.base).port)), 'not the callback');
    assert.ok(!isAllowed(setup, 'github.com', 443), 'not GitHub');
    // With no registries allowed, setup reaches nothing; a prompt run runs no setup at all.
    await runner(cb, backend, { mode: 'locked', registries: [] }).startFix(fix());
    assert.equal(backend.specs[1]!.env['EGRESS_SETUP_ALLOW'], '');
    await r.startPrompt(prompt({ extraEnv: { EGRESS_SETUP_ALLOW: 'evil.example' } }));
    assert.equal(backend.specs[2]!.env['EGRESS_SETUP_ALLOW'], '', 'a repository variable cannot set it');
  } finally {
    cb.close();
  }
});

test('egress: a review gets no registry and no GitHub; a plan gets GitHub to clone, still no registry', async () => {
  const cb = await callbackServer();
  try {
    const backend = new ScriptedSandboxBackend(answering('ok'));
    const r = runner(cb, backend);
    await r.startPrompt(prompt());
    await r.startPrompt(prompt({ repo: { fullName: 'acme/app', baseBranch: 'main', cloneToken: CLONE_TOKEN } }));
    const [review, plan] = backend.specs.map((s) => lists(s.env));
    assert.ok(isAllowed(review!.run, 'api.anthropic.com', 443));
    assert.ok(!isAllowed(review!.run, 'registry.npmjs.org', 443), 'nothing to install: it runs no command');
    assert.deepEqual(review!.clone, []);
    assert.ok(!isAllowed(plan!.run, 'registry.npmjs.org', 443));
    assert.ok(isAllowed(plan!.clone, 'github.com', 443));
  } finally {
    cb.close();
  }
});

test('egress: each codex credential reaches its own provider hosts', () => {
  const base = { callbackBase: 'https://quellbot.example.com', clones: false, installs: false };
  const key = parseAllowlist(egressEnv(DEFAULT_EGRESS, { ...base, lane: 'codex', credKind: OPENAI.kind })['EGRESS_ALLOW']);
  assert.ok(isAllowed(key, 'api.openai.com', 443) && !isAllowed(key, 'chatgpt.com', 443) && !isAllowed(key, 'api.anthropic.com', 443));
  const chatgpt = parseAllowlist(egressEnv(DEFAULT_EGRESS, { ...base, lane: 'codex', credKind: CHATGPT.kind })['EGRESS_ALLOW']);
  assert.ok(isAllowed(chatgpt, 'chatgpt.com', 443) && isAllowed(chatgpt, 'auth.openai.com', 443));
  assert.ok(isAllowed(chatgpt, 'quellbot.example.com', 443), 'an https callback on the default port');
});

test('egress: a callback on plain http or an IPv6 address is allowed on exactly its port', () => {
  const env = (callbackBase: string) =>
    parseAllowlist(
      egressEnv(DEFAULT_EGRESS, { lane: 'claude', credKind: 'x', callbackBase, clones: false, installs: false })['EGRESS_ALLOW'],
    );
  assert.ok(isAllowed(env('http://quellbot:8080'), 'quellbot', 8080));
  assert.ok(isAllowed(env('http://host.docker.internal'), 'host.docker.internal', 80));
  assert.ok(isAllowed(env('http://[fd00::5]:8788'), 'fd00::5', 8788));
});

test('egress: a repository env var cannot loosen the lockdown', async () => {
  const cb = await callbackServer();
  try {
    const backend = new ScriptedSandboxBackend(handingBack({ outcome: 'no_fix' }));
    const extraEnv = { EGRESS: 'open', EGRESS_ALLOW: 'evil.example', EGRESS_CLONE_ALLOW: 'evil.example', NODE_ENV: 'test' };
    await runner(cb, backend).startFix(fix({ extraEnv }));
    const env = backend.specs[0]!.env;
    assert.equal(env['EGRESS'], 'locked');
    assert.ok(!env['EGRESS_ALLOW']!.includes('evil') && !env['EGRESS_CLONE_ALLOW']!.includes('evil'));
    assert.equal(env['NODE_ENV'], 'test');
  } finally {
    cb.close();
  }
});

test('egress: SANDBOX_EGRESS=open sends no allowlist and starts the sandbox with nothing to lock', async () => {
  const cb = await callbackServer();
  try {
    const backend = new ScriptedSandboxBackend(answering('ok'));
    await runner(cb, backend, { mode: 'open', registries: [] }).startPrompt(prompt());
    const spec = backend.specs[0]!;
    assert.equal(spec.egress, 'open');
    assert.equal(spec.env['EGRESS'], 'open');
    assert.equal(spec.env['EGRESS_ALLOW'], undefined);
  } finally {
    cb.close();
  }
});

test('egress: registries are named presets or host names, and none narrows them to nothing', () => {
  assert.deepEqual(registryHosts('npm'), ['registry.npmjs.org', 'registry.yarnpkg.com']);
  assert.deepEqual(registryHosts('pypi, npm.example.com:4873, *.pkg.dev'), [
    'pypi.org',
    'files.pythonhosted.org',
    'npm.example.com:4873',
    '*.pkg.dev',
  ]);
  assert.deepEqual(registryHosts('none'), []);
  assert.equal(checkRegistries('npm,go'), null);
  assert.equal(checkRegistries('none'), null);
  assert.match(checkRegistries('npm,maven') ?? '', /"maven" is not one/);
  assert.match(checkRegistries('none,npm') ?? '', /none on its own/);
  assert.match(checkRegistries('https://registry.example.com') ?? '', /is not one/);
});

test('egress: every host the control plane can send is one the sandbox proxy accepts, and the proxy agrees on what it rejects', () => {
  const sent = [
    ...Object.values(REGISTRY_PRESETS).flat(),
    'api.anthropic.com',
    'chatgpt.com',
    'auth.openai.com',
    'api.openai.com',
    'github.com',
  ];
  for (const h of sent) assert.ok(isEgressHost(h) && parseAllowEntry(h), h);
  for (const h of ['registry.example.com', '*.example.com', 'host:8080', 'single']) assert.ok(isEgressHost(h) && parseAllowEntry(h), h);
  for (const h of ['*.com', 'host:0', 'host:99999', 'a b', 'http://x', '-x.example']) {
    assert.equal(isEgressHost(h), false, h);
    assert.equal(parseAllowEntry(h), null, h);
  }
  for (const kind of ['claude_oauth_token', 'anthropic_api_key', 'openai_api_key', 'chatgpt_token']) {
    const env = egressEnv(DEFAULT_EGRESS, {
      lane: kind.includes('openai') || kind.includes('chatgpt') ? 'codex' : 'claude',
      credKind: kind,
      callbackBase: 'http://172.18.0.2:8080',
      clones: true,
      installs: true,
    });
    assert.doesNotThrow(() => parseAllowlist(env['EGRESS_ALLOW']));
    assert.doesNotThrow(() => parseAllowlist(env['EGRESS_CLONE_ALLOW']));
  }
});

test('egress settings: locked by default; open warns loudly; a bad registry list stops the server', () => {
  const deployment = {
    PUBLIC_URL: 'https://quellbot.example.com',
    GITHUB_APP_ID: '1',
    GITHUB_APP_PRIVATE_KEY: '-----BEGIN RSA PRIVATE KEY-----\nMIIB\n-----END RSA PRIVATE KEY-----',
    GITHUB_WEBHOOK_SECRET: 'w'.repeat(40),
    SECRET_KEY: 'k'.repeat(40),
    DATABASE_URL: 'postgres://q:pw@db:5432/q',
    GITHUB_APP_CLIENT_ID: 'Iv1.abc',
    GITHUB_OAUTH_CLIENT_SECRET: 'x',
  };
  const locked = loadServerConfig(deployment);
  assert.ok(locked.ok);
  assert.deepEqual(locked.config.egress, DEFAULT_EGRESS);
  assert.deepEqual(locked.warnings, []);

  const narrowed = loadServerConfig({ ...deployment, SANDBOX_EGRESS_REGISTRIES: 'none' });
  assert.ok(narrowed.ok);
  assert.deepEqual(narrowed.config.egress.registries, []);

  const open = loadServerConfig({ ...deployment, SANDBOX_EGRESS: 'open' });
  assert.ok(open.ok);
  assert.equal(open.config.egress.mode, 'open');
  assert.ok(open.warnings.some((w) => w.startsWith('SANDBOX_EGRESS=open') && w.includes('NOT locked down')));

  const bad = loadServerConfig({ ...deployment, SANDBOX_EGRESS: 'off', SANDBOX_EGRESS_REGISTRIES: 'npm,maven' });
  assert.ok(!bad.ok);
  assert.ok(bad.problems.some((p) => p.startsWith('SANDBOX_EGRESS must be one of locked, open')));
  assert.ok(bad.problems.some((p) => p.startsWith('SANDBOX_EGRESS_REGISTRIES must be')));
});

// --- a sandbox that did not lock itself down -----------------------------------

test('egress: with the lockdown required, a sandbox gets its task only once it says egress is locked', async () => {
  const warnings: string[] = [];
  const cb = await callbackServer({ requireEgressLock: true, log: (m) => warnings.push(m) });
  try {
    const locked = cb.runnerTasks.create({ lane: 'claude', model: 'm', maxTurns: 12, systemPrompt: 's', userPrompt: 'u' }, 5_000);
    const url = `${cb.base}/runner/task/${locked.id}?token=${locked.token}`;
    const ok = await fetch(url, { headers: { 'X-Quellbot-Egress': 'locked' } });
    assert.equal(ok.status, 200);
    assert.equal(((await ok.json()) as { userPrompt: string }).userPrompt, 'u');
    cb.runnerTasks.cancel(locked.id); // done with it: no timer left running

    // An image from before the lockdown sends no header; one with egress open says so.
    for (const headers of [{}, { 'X-Quellbot-Egress': 'open' }]) {
      const slot = cb.runnerTasks.createFix({ lane: 'claude', model: 'm', maxTurns: 40, prompt: 'the build prompt' }, 5_000);
      const res = await fetch(`${cb.base}/runner/task/${slot.id}?token=${slot.token}`, { headers });
      assert.equal(res.status, 409);
      assert.ok(!(await res.text()).includes('the build prompt'), 'the untrusted prompt never reaches it');
      assert.equal(await slot.wait, null, 'the run settles at once instead of at its timeout');
    }
    assert.ok(warnings.some((w) => w.includes('did not lock its egress down')));

    const unknown = await fetch(`${cb.base}/runner/task/nope?token=nope`);
    assert.equal(unknown.status, 404, 'a bad token is still just unknown');
  } finally {
    cb.close();
  }
});
