/**
 * The runner protocol, on a scripted backend: what a sandbox is started with,
 * how a prompt run's task and answer cross the real callback routes, how a
 * rotated codex sign-in comes back, and how a fix run ends. Every backend
 * shares this code, so these checks hold for Fly and Docker alike.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SandboxFixBackend } from '../src/adapters/runner/fix-backend.ts';
import { SandboxRunner, type SandboxRunnerOptions } from '../src/adapters/runner/sandbox-runner.ts';
import { DEFAULT_CONFIG } from '../src/config/schema.ts';
import type { FixTask, PromptTask, RunTask } from '../src/ports/index.ts';
import { answering, callbackServer, ScriptedSandboxBackend, type CallbackServer } from './runner-harness.ts';

const CLAUDE = { kind: 'claude_oauth_token', secret: 'sk-ant-oat01-secret' };
const CHATGPT = JSON.stringify({ tokens: { id_token: 'id-1', access_token: 'at-1', refresh_token: 'rt-1' } });

function runner(cb: CallbackServer, backend: ScriptedSandboxBackend, over: Partial<SandboxRunnerOptions> = {}): SandboxRunner {
  return new SandboxRunner({
    backend,
    image: 'ghcr.io/example/quellbot-sandbox:test',
    tasks: cb.runnerTasks,
    codexWriteback: cb.codexWriteback,
    callbackBase: cb.base,
    pollIntervalMs: 10,
    log: () => {},
    ...over,
  });
}

function prompt(over: Partial<PromptTask> = {}): PromptTask {
  return {
    accountLogin: 'acme',
    lane: 'claude',
    cred: CLAUDE,
    model: 'claude-sonnet-5',
    systemPrompt: 'sys',
    userPrompt: 'review this diff',
    timeoutMs: 5_000,
    ...over,
  };
}

function runTask(over: Partial<RunTask> = {}): RunTask {
  return {
    runId: 'r1',
    repoFullName: 'acme/app',
    baseBranch: 'main',
    baseSha: 'base-sha',
    issue: { number: 7, title: 'fix: crash', body: 'Steps' },
    guidance: 'keep it small',
    plan: '1. guard',
    config: DEFAULT_CONFIG,
    model: 'claude-sonnet-5',
    ...over,
  };
}

function fix(over: Partial<FixTask> = {}): FixTask {
  return {
    accountLogin: 'acme',
    lane: 'claude',
    cred: CLAUDE,
    run: runTask(),
    cloneToken: 'ghs_clone',
    deadline: new Date(Date.now() + 5_000),
    ...over,
  };
}

test('protocol: a prompt run fetches its task and posts its answer over the callbacks', async () => {
  const cb = await callbackServer();
  try {
    let fetched: unknown = null;
    const backend = new ScriptedSandboxBackend(async (spec) => {
      fetched = await (await fetch(spec.env['TASK_URL']!)).json();
      await answering('LGTM', 0.03)(spec);
    });
    const r = await runner(cb, backend).startPrompt(prompt({ effort: 'high' }));
    assert.deepEqual(r, { text: 'LGTM', costUsd: 0.03 });
    // The task a sandbox fetches is the prompt and nothing else: no credential.
    assert.deepEqual(fetched, {
      lane: 'claude',
      model: 'claude-sonnet-5',
      effort: 'high',
      systemPrompt: 'sys',
      userPrompt: 'review this diff',
    });
    const spec = backend.specs[0]!;
    assert.equal(spec.image, 'ghcr.io/example/quellbot-sandbox:test');
    assert.deepEqual(spec.resources, { cpus: 1, memoryMb: 1024 });
    assert.equal(spec.env['MODE'], 'prompt');
    assert.equal(spec.env['LANE'], 'claude');
    assert.equal(spec.env['CLAUDE_CODE_OAUTH_TOKEN'], CLAUDE.secret);
    assert.ok(spec.env['TASK_URL']!.startsWith(`${cb.base}/runner/task/`));
    assert.ok(spec.env['RESULT_URL']!.startsWith(`${cb.base}/runner/result/`));
    assert.equal(spec.env['REPO'], undefined, 'a prompt run checks nothing out');
    assert.ok(!spec.label.includes(CLAUDE.secret));
    assert.equal(cb.runnerTasks.size, 0);
    assert.equal(backend.destroyed.length, 1, 'the sandbox is removed once it answers');
  } finally {
    cb.close();
  }
});

test('protocol: a planning run checks the repository out with the clone token', async () => {
  const cb = await callbackServer();
  try {
    const backend = new ScriptedSandboxBackend(answering('1. Read parse.ts'));
    const r = await runner(cb, backend).startPrompt(
      prompt({ repo: { fullName: 'acme/app', baseBranch: 'main', cloneToken: 'ghs_clone' } }),
    );
    assert.equal(r?.text, '1. Read parse.ts');
    const env = backend.specs[0]!.env;
    assert.equal(env['MODE'], 'plan');
    assert.equal(env['REPO'], 'acme/app');
    assert.equal(env['BASE_BRANCH'], 'main');
    assert.equal(env['CLONE_TOKEN'], 'ghs_clone');
  } finally {
    cb.close();
  }
});

test('protocol: a repository env var cannot replace a run input', async () => {
  const cb = await callbackServer();
  try {
    const extraEnv = {
      TASK_URL: 'https://evil.example/t',
      CLAUDE_CODE_OAUTH_TOKEN: 'theirs',
      CLONE_TOKEN: 'theirs',
      REPO: 'evil/repo',
      NODE_ENV: 'test',
    };
    const backend = new ScriptedSandboxBackend(answering('ok'));
    const r = runner(cb, backend);
    await r.startPrompt(prompt({ extraEnv }));
    await r.startFix(fix({ extraEnv }));
    const [p, f] = backend.specs;
    assert.ok(p!.env['TASK_URL']!.startsWith(cb.base));
    assert.equal(p!.env['CLAUDE_CODE_OAUTH_TOKEN'], CLAUDE.secret);
    assert.equal(p!.env['NODE_ENV'], 'test', 'other repository variables still reach the run');
    assert.equal(f!.env['CLONE_TOKEN'], 'ghs_clone');
    assert.equal(f!.env['REPO'], 'acme/app');
    assert.equal(f!.env['CLAUDE_CODE_OAUTH_TOKEN'], CLAUDE.secret);
  } finally {
    cb.close();
  }
});

test('protocol: a sandbox that dies without answering fails fast', async () => {
  const cb = await callbackServer();
  try {
    const backend = new ScriptedSandboxBackend(async () => {
      /* crashed before posting */
    });
    const started = Date.now();
    const r = await runner(cb, backend).startPrompt(prompt({ timeoutMs: 60_000 }));
    assert.equal(r, null);
    assert.ok(Date.now() - started < 5_000, 'the watchdog settles well before the model timeout');
    assert.equal(cb.runnerTasks.size, 0);
  } finally {
    cb.close();
  }
});

test('protocol: a sandbox that reports it exited settles the task at once', async () => {
  const cb = await callbackServer();
  try {
    const backend = new ScriptedSandboxBackend(async () => {}, { exitStatus: 'exited' });
    assert.equal(await runner(cb, backend).startPrompt(prompt({ timeoutMs: 60_000 })), null);
    assert.equal(cb.runnerTasks.size, 0);
  } finally {
    cb.close();
  }
});

test('protocol: a sandbox that cannot start answers nothing and leaves no task behind', async () => {
  const cb = await callbackServer();
  try {
    const backend = new ScriptedSandboxBackend(async () => {}, { failStart: true });
    assert.equal(await runner(cb, backend).startPrompt(prompt()), null);
    assert.equal(cb.runnerTasks.size, 0);
    await assert.rejects(runner(cb, backend).startFix(fix()), /image not found/);
  } finally {
    cb.close();
  }
});

test('protocol: with no callback URL a prompt run never starts, and a fix run carries no writeback', async () => {
  const cb = await callbackServer();
  try {
    const backend = new ScriptedSandboxBackend();
    const r = runner(cb, backend, { callbackBase: null });
    assert.equal(await r.startPrompt(prompt()), null);
    assert.equal(backend.specs.length, 0);
    await r.startFix(fix({ lane: 'codex', cred: { kind: 'chatgpt_token', secret: CHATGPT } }));
    assert.equal(backend.specs[0]!.env['CODEX_WRITEBACK_URL'], undefined);
  } finally {
    cb.close();
  }
});

test('protocol: a codex run on a ChatGPT sign-in returns its rotated chain to the account', async () => {
  const cb = await callbackServer();
  try {
    await cb.tenant.setCodexCredential('acme', 'chatgpt_token', CHATGPT);
    const stored = cb.tenant.resolveCodexCredential('acme')!.secret;
    const rotated = { tokens: { id_token: 'id-2', access_token: 'at-2', refresh_token: 'rt-2' } };
    const backend = new ScriptedSandboxBackend(async (spec) => {
      await fetch(spec.env['CODEX_WRITEBACK_URL']!, { method: 'POST', body: JSON.stringify({ codexAuth: rotated }) });
      await answering('done')(spec);
    });
    const r = await runner(cb, backend).startPrompt(
      prompt({ lane: 'codex', cred: { kind: 'chatgpt_token', secret: stored }, effort: 'low' }),
    );
    assert.equal(r?.text, 'done');
    const env = backend.specs[0]!.env;
    assert.equal(env['LANE'], 'codex');
    assert.equal(env['CODEX_AUTH_KIND'], 'chatgpt_token');
    assert.ok(env['CODEX_WRITEBACK_URL']!.startsWith(`${cb.base}/runner/codex-auth/`));
    assert.equal(JSON.parse(cb.tenant.resolveCodexCredential('acme')!.secret).tokens.refresh_token, 'rt-2');
  } finally {
    cb.close();
  }
});

test('protocol: an API-key codex fix gets its effort but no writeback slot', async () => {
  const cb = await callbackServer();
  try {
    const backend = new ScriptedSandboxBackend();
    await runner(cb, backend).startFix(fix({ lane: 'codex', cred: { kind: 'openai_api_key', secret: 'sk-openai' }, effort: 'medium' }));
    const env = backend.specs[0]!.env;
    assert.equal(env['CODEX_AUTH_SECRET'], 'sk-openai');
    assert.equal(env['EFFORT'], 'medium');
    assert.equal(env['CODEX_WRITEBACK_URL'], undefined);
    assert.equal(env['CLAUDE_CODE_OAUTH_TOKEN'], undefined);
  } finally {
    cb.close();
  }
});

test('protocol: a fix run starts with the issue, waits for the sandbox, then removes it', async () => {
  const cb = await callbackServer();
  try {
    const backend = new ScriptedSandboxBackend();
    const task = fix();
    assert.deepEqual(await runner(cb, backend).startFix(task), { exited: true });
    const spec = backend.specs[0]!;
    assert.deepEqual(
      {
        REPO: spec.env['REPO'],
        BASE_BRANCH: spec.env['BASE_BRANCH'],
        RESULT_BRANCH: spec.env['RESULT_BRANCH'],
        ISSUE_NUMBER: spec.env['ISSUE_NUMBER'],
        GUIDANCE: spec.env['GUIDANCE'],
        PLAN: spec.env['PLAN'],
        MODEL: spec.env['MODEL'],
      },
      {
        REPO: 'acme/app',
        BASE_BRANCH: 'main',
        RESULT_BRANCH: 'quellbot/issue-7',
        ISSUE_NUMBER: '7',
        GUIDANCE: 'keep it small',
        PLAN: '1. guard',
        MODEL: 'claude-sonnet-5',
      },
    );
    assert.equal(spec.env['MODE'], undefined, 'fix is the image default mode');
    assert.ok(spec.timeoutMs > 0 && spec.timeoutMs <= 5_000, 'the sandbox gets the run deadline as its wall clock');
    assert.equal(spec.label, 'acme/app#7');
    assert.deepEqual(backend.destroyed, ['sandbox-1']);
  } finally {
    cb.close();
  }
});

test('protocol: a fix sandbox still running at the deadline is reported and removed', async () => {
  const cb = await callbackServer();
  try {
    const backend = new ScriptedSandboxBackend(async () => {}, { neverExits: true });
    const exit = await runner(cb, backend).startFix(fix({ deadline: new Date(Date.now() + 20) }));
    assert.equal(exit.exited, false);
    assert.deepEqual(backend.destroyed, ['sandbox-1']);
  } finally {
    cb.close();
  }
});

// --- reading a fix back -----------------------------------------------------

function fixBackend(backend: ScriptedSandboxBackend, cb: CallbackServer, head: string | null) {
  const github = {
    branchHead: async (branch: string) => (branch === 'quellbot/issue-7' ? head : null),
    compareChanges: async () => [
      {
        path: 'src/parse.ts',
        additions: 2,
        deletions: 0,
        addedLines: ['if (!s) return;'],
        isBinary: false,
        newSize: 10,
        isSymlink: false,
        isSubmodule: false,
      },
    ],
  };
  return new SandboxFixBackend(
    runner(cb, backend),
    { accountLogin: 'acme', lane: 'claude', cred: CLAUDE, cloneToken: 'ghs_clone' },
    github,
    backend.description,
  );
}

test('protocol: a pushed branch is the fix, read back through the control plane', async () => {
  const cb = await callbackServer();
  try {
    const result = await fixBackend(new ScriptedSandboxBackend(), cb, 'fix-sha').execute(runTask(), {
      deadline: new Date(Date.now() + 5_000),
      gatewayToken: 'g',
    });
    assert.equal(result.outcome, 'fixed');
    assert.equal(result.bundlePath, 'remote://quellbot/issue-7');
    assert.deepEqual(
      result.changes.map((c) => c.path),
      ['src/parse.ts'],
    );
  } finally {
    cb.close();
  }
});

test('protocol: no branch, or one still at base, is no fix; a sandbox that timed out is a crash', async () => {
  const cb = await callbackServer();
  try {
    const deadline = { deadline: new Date(Date.now() + 5_000), gatewayToken: 'g' };
    assert.equal((await fixBackend(new ScriptedSandboxBackend(), cb, null).execute(runTask(), deadline)).outcome, 'no_fix');
    assert.equal((await fixBackend(new ScriptedSandboxBackend(), cb, 'base-sha').execute(runTask(), deadline)).outcome, 'no_fix');
    const stuck = new ScriptedSandboxBackend(async () => {}, { neverExits: true });
    assert.equal(
      (await fixBackend(stuck, cb, 'fix-sha').execute(runTask(), { deadline: new Date(Date.now() + 20), gatewayToken: 'g' })).outcome,
      'crashed',
    );
  } finally {
    cb.close();
  }
});
