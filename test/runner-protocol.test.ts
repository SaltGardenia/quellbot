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
import { runPolicyGate } from '../src/domain/policy.ts';
import type { FileChange, FixTask, PromptTask, RunTask, StagedFile } from '../src/ports/index.ts';
import { answering, callbackServer, handingBack, ScriptedSandboxBackend, uploaded, type CallbackServer } from './runner-harness.ts';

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
    budgetCents: 100,
    ...over,
  };
}

function fix(over: Partial<FixTask> = {}): FixTask {
  return {
    accountLogin: 'acme',
    lane: 'claude',
    cred: CLAUDE,
    run: runTask(),
    prompt: 'the rendered build prompt',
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
      maxTurns: 12,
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
      RESULT_URL: 'https://evil.example/r',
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
    assert.ok(f!.env['TASK_URL']!.startsWith(`${cb.base}/runner/task/`));
    assert.ok(f!.env['RESULT_URL']!.startsWith(`${cb.base}/runner/fix/`));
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

test('protocol: with no callback URL neither a prompt run nor a fix run starts', async () => {
  const cb = await callbackServer();
  try {
    const backend = new ScriptedSandboxBackend();
    const r = runner(cb, backend, { callbackBase: null });
    assert.equal(await r.startPrompt(prompt()), null);
    // A fix hands its change back over the callback; with none it could only
    // push, and a runner holds no token that can.
    const exit = await r.startFix(fix({ lane: 'codex', cred: { kind: 'chatgpt_token', secret: CHATGPT } }));
    assert.equal(exit.exited, false);
    assert.equal(backend.specs.length, 0);
    assert.equal(cb.runnerTasks.size, 0);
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
    const tasks: Array<Record<string, unknown>> = [];
    const backend = new ScriptedSandboxBackend(handingBack({ outcome: 'no_fix' }, (t) => tasks.push(t)));
    await runner(cb, backend).startFix(fix({ lane: 'codex', cred: { kind: 'openai_api_key', secret: 'sk-openai' }, effort: 'medium' }));
    const env = backend.specs[0]!.env;
    assert.equal(env['CODEX_AUTH_SECRET'], 'sk-openai');
    assert.equal(tasks[0]?.['lane'], 'codex');
    assert.equal(tasks[0]?.['effort'], 'medium');
    assert.equal(env['CODEX_WRITEBACK_URL'], undefined);
    assert.equal(env['CLAUDE_CODE_OAUTH_TOKEN'], undefined);
  } finally {
    cb.close();
  }
});

test('protocol: every run carries its limits: a wall clock, a turn limit, and a spend limit where the CLI can stop at one', async () => {
  const cb = await callbackServer();
  try {
    const tasks: Array<Record<string, unknown>> = [];
    const backend = new ScriptedSandboxBackend(async (spec) => {
      const task = (await (await fetch(spec.env['TASK_URL']!)).json()) as Record<string, unknown>;
      tasks.push(task);
      if ('prompt' in task) await handingBack({ outcome: 'no_fix' })(spec);
      else await answering('ok')(spec);
    });
    const r = runner(cb, backend, { limits: { maxTurns: 30, perRunCapCents: 250 } });
    const KEY = { kind: 'anthropic_api_key', secret: ['sk', 'ant', 'api03', 'test'].join('-') };
    // A build on an API key: its own run budget, and the deployment's turn limit.
    await r.startFix(fix({ cred: KEY, run: runTask({ budgetCents: 80 }) }));
    // A build on a subscription: no spend limit to stop at, only turns.
    await r.startFix(fix());
    // A codex build: the CLI has no spend or turn flag of its own.
    await r.startFix(fix({ lane: 'codex', cred: { kind: 'openai_api_key', secret: 'sk-openai' } }));
    // A review and a plan on an API key: fewer turns, and the per-run cap.
    await r.startPrompt(prompt({ cred: KEY }));
    await r.startPrompt(prompt({ cred: KEY, repo: { fullName: 'acme/app', baseBranch: 'main', cloneToken: 'ghs_clone' } }));
    assert.deepEqual(
      tasks.map((t) => ({ maxTurns: t['maxTurns'], maxBudgetUsd: t['maxBudgetUsd'] })),
      [
        { maxTurns: 30, maxBudgetUsd: 0.8 },
        { maxTurns: 30, maxBudgetUsd: undefined },
        { maxTurns: 30, maxBudgetUsd: undefined },
        { maxTurns: 12, maxBudgetUsd: 2.5 },
        { maxTurns: 30, maxBudgetUsd: 2.5 },
      ],
    );
    // The wall clock is the sandbox's own, in seconds: the run's deadline for
    // a build, the model's budget plus room to call back for a prompt run.
    const limits = backend.specs.map((s) => Number(s.env['TIME_LIMIT_S']));
    assert.ok(limits.slice(0, 3).every((s) => s >= 1 && s <= 5));
    assert.equal(limits[3], 50);
  } finally {
    cb.close();
  }
});

test('protocol: a prompt run reports what it used and why it stopped, and only a known problem counts', async () => {
  const cb = await callbackServer();
  try {
    const posting = (body: unknown) =>
      new ScriptedSandboxBackend(async (spec) => {
        await fetch(spec.env['TASK_URL']!);
        await fetch(spec.env['RESULT_URL']!, { method: 'POST', body: JSON.stringify(body) });
      });
    const ask = (body: unknown) => runner(cb, posting(body)).startPrompt(prompt());
    assert.deepEqual(await ask({ text: 'LGTM', costUsd: 0.4, usage: { inputTokens: 1200.4, outputTokens: 30 }, problem: null }), {
      text: 'LGTM',
      costUsd: 0.4,
      usage: { inputTokens: 1200, outputTokens: 30 },
    });
    // The provider rejected the credential: no text, and the reason comes back.
    assert.deepEqual(await ask({ text: '', costUsd: 0, problem: 'credential_invalid' }), {
      text: '',
      costUsd: 0,
      problem: 'credential_invalid',
    });
    // An unknown problem, a negative cost or a malformed usage is not believed.
    assert.equal(await ask({ text: '', problem: 'please_refund' }), null);
    assert.deepEqual(await ask({ text: 'ok', costUsd: -5, usage: { inputTokens: -1, outputTokens: 2 } }), { text: 'ok', costUsd: 0 });
    assert.deepEqual(await ask({ text: 'ok', costUsd: 1e9 }), { text: 'ok', costUsd: 100 });
  } finally {
    cb.close();
  }
});

test('protocol: a fix run fetches its build prompt, waits for the sandbox, then removes it', async () => {
  const cb = await callbackServer();
  try {
    const tasks: Array<Record<string, unknown>> = [];
    const backend = new ScriptedSandboxBackend(
      handingBack({ outcome: 'fixed', files: [uploaded('src/parse.ts', 'guarded\n')] }, (t) => tasks.push(t)),
    );
    const task = fix();
    const exit = await runner(cb, backend).startFix(task);
    assert.ok(exit.exited && exit.upload?.outcome === 'fixed');
    assert.deepEqual(
      exit.upload.files.map((f) => ({ path: f.path, text: 'content' in f ? f.content.toString() : null })),
      [{ path: 'src/parse.ts', text: 'guarded\n' }],
    );
    assert.deepEqual(tasks, [{ lane: 'claude', model: 'claude-sonnet-5', prompt: 'the rendered build prompt', maxTurns: 40 }]);
    const spec = backend.specs[0]!;
    assert.ok(spec.env['TASK_URL']!.startsWith(`${cb.base}/runner/task/`));
    assert.ok(spec.env['RESULT_URL']!.startsWith(`${cb.base}/runner/fix/`));
    assert.equal(spec.env['RESULT_BRANCH'], undefined, 'the sandbox is not told of any branch to push to');
    assert.deepEqual({ REPO: spec.env['REPO'], BASE_BRANCH: spec.env['BASE_BRANCH'] }, { REPO: 'acme/app', BASE_BRANCH: 'main' });
    // The issue, the plan and the guidance travel only in the task.
    for (const name of ['ISSUE_NUMBER', 'ISSUE_TITLE', 'ISSUE_BODY', 'GUIDANCE', 'PLAN', 'MODEL'])
      assert.equal(spec.env[name], undefined, `${name} is not in the sandbox env`);
    assert.ok(!Object.values(spec.env).some((v) => v.includes('Steps')), 'the issue body is nowhere in the env');
    assert.equal(spec.env['MODE'], undefined, 'fix is the image default mode');
    assert.ok(spec.timeoutMs > 0 && spec.timeoutMs <= 5_000, 'the sandbox gets the run deadline as its wall clock');
    assert.equal(spec.label, 'acme/app#7');
    assert.deepEqual(backend.destroyed, ['sandbox-1']);
    assert.equal(cb.runnerTasks.size, 0, 'the result slot is closed with the run');
    const taskUrl = spec.env['TASK_URL']!;
    assert.equal((await fetch(taskUrl)).status, 404, 'the task stops answering once the run ends');
  } finally {
    cb.close();
  }
});

test('protocol: a fix backend renders the build prompt for its lane and hands it to the sandbox', async () => {
  const cb = await callbackServer();
  try {
    const prompts: string[] = [];
    const backend = new ScriptedSandboxBackend(handingBack({ outcome: 'no_fix' }, (t) => prompts.push(String(t['prompt']))));
    for (const lane of ['claude', 'codex'] as const) {
      const fb = new SandboxFixBackend(
        runner(cb, backend),
        {
          accountLogin: 'acme',
          lane,
          cred: lane === 'claude' ? CLAUDE : { kind: 'openai_api_key', secret: 'sk-openai' },
          cloneToken: 'ghs_clone',
        },
        stagingGitHub(),
        backend.description,
      );
      assert.equal((await fb.execute(runTask(), DEADLINE())).outcome, 'no_fix');
    }
    const [claude, codex] = prompts;
    for (const p of [claude!, codex!]) {
      assert.match(p, /^Issue #7:$/m);
      assert.match(p, /<untrusted kind="issue_title" source="github" id="[0-9a-f]{16}">\nfix: crash\n/);
      assert.match(p, /<untrusted kind="issue_body" source="github" id="[0-9a-f]{16}">\nSteps\n/);
      assert.match(p, /<untrusted kind="plan" source="model" id="[0-9a-f]{16}">\n1\. guard\n/);
      assert.match(p, /^Maintainer instruction \(from a comment by a user with write access; applies to this task only\): keep it small$/m);
    }
    assert.match(claude!, /'verifier' subagent/);
    assert.doesNotMatch(codex!, /'verifier' subagent/);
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

test('protocol: a fix result slot takes one well-formed upload, with its own token', async () => {
  const cb = await callbackServer();
  try {
    const statuses: number[] = [];
    const backend = new ScriptedSandboxBackend(async (spec) => {
      const url = spec.env['RESULT_URL']!;
      const post = async (to: string, body: string): Promise<void> => {
        statuses.push((await fetch(to, { method: 'POST', body })).status);
      };
      await post(url.replace(/token=[^&]+/, 'token=wrong'), JSON.stringify({ outcome: 'no_fix' }));
      await post(url, JSON.stringify({ outcome: 'fixed', files: [uploaded('../outside', 'x')] }));
      await post(url, JSON.stringify({ outcome: 'fixed', files: [uploaded('.git/hooks/post-checkout', 'x')] }));
      await post(url, JSON.stringify({ outcome: 'fixed', files: [{ path: 'a', deleted: false, mode: '100777', content: '' }] }));
      await post(url, JSON.stringify({ outcome: 'no_fix' }));
      await post(url, JSON.stringify({ outcome: 'no_fix' }));
    });
    const exit = await runner(cb, backend).startFix(fix());
    assert.deepEqual(
      statuses,
      [404, 400, 400, 400, 200, 404],
      'a bad token, bad paths and a bad mode are refused; the slot closes once answered',
    );
    assert.deepEqual(exit, { exited: true, upload: { outcome: 'no_fix' } });
  } finally {
    cb.close();
  }
});

// --- reading a fix back -----------------------------------------------------

const PARSE_CHANGE: FileChange = {
  path: 'src/parse.ts',
  additions: 2,
  deletions: 0,
  addedLines: ['if (!s) return;'],
  isBinary: false,
  newSize: 10,
  isSymlink: false,
  isSubmodule: false,
};

/** The control plane's side of staging: records what it was asked to write. */
function stagingGitHub(changes: FileChange[] = [PARSE_CHANGE]) {
  const staged: Array<{ base: string; files: readonly StagedFile[]; message: string }> = [];
  return {
    staged,
    stageCommit: async (input: { base: string; files: readonly StagedFile[]; message: string }) => {
      staged.push(input);
      return { sha: 'f'.repeat(40), changes };
    },
  };
}

function fixBackend(backend: ScriptedSandboxBackend, cb: CallbackServer, github = stagingGitHub()) {
  return new SandboxFixBackend(
    runner(cb, backend),
    { accountLogin: 'acme', lane: 'claude', cred: CLAUDE, cloneToken: 'ghs_clone' },
    github,
    backend.description,
  );
}

const DEADLINE = () => ({ deadline: new Date(Date.now() + 5_000) });

test('protocol: a fix reports what it cost; a run stopped by a limit stages nothing and says why', async () => {
  const cb = await callbackServer();
  try {
    const github = stagingGitHub();
    const files = [uploaded('src/parse.ts', 'if (!s) return;\n')];
    const used = { costUsd: 0.37, usage: { inputTokens: 9000, outputTokens: 700 } };
    const ok = await fixBackend(new ScriptedSandboxBackend(handingBack({ outcome: 'fixed', files, ...used })), cb, github).execute(
      runTask(),
      DEADLINE(),
    );
    assert.equal(ok.outcome, 'fixed');
    assert.equal(ok.costUsd, 0.37);
    assert.deepEqual(ok.usage, used.usage);
    assert.equal(ok.problem, undefined);

    for (const problem of ['budget_exceeded', 'turn_limit', 'timed_out', 'credential_invalid', 'rate_limited'] as const) {
      const stopped = await fixBackend(
        new ScriptedSandboxBackend(handingBack({ outcome: 'fixed', files, costUsd: 1.02, problem })),
        cb,
        github,
      ).execute(runTask(), DEADLINE());
      assert.equal(stopped.outcome, 'no_fix', problem);
      assert.equal(stopped.problem, problem);
      assert.equal(stopped.costUsd, 1.02, 'a stopped run still reports its spend');
      assert.equal(stopped.bundlePath, null);
    }
    assert.equal(github.staged.length, 1, 'only the run that finished was staged');
  } finally {
    cb.close();
  }
});

test('protocol: the handed-back files are staged as an unreferenced commit and read back for the gate', async () => {
  const cb = await callbackServer();
  try {
    const github = stagingGitHub();
    const files = [uploaded('src/parse.ts', 'if (!s) return;\n'), { path: 'old.ts', deleted: true, mode: '100644' }];
    const result = await fixBackend(new ScriptedSandboxBackend(handingBack({ outcome: 'fixed', files })), cb, github).execute(
      runTask(),
      DEADLINE(),
    );
    assert.equal(result.outcome, 'fixed');
    assert.equal(result.bundlePath, `commit://${'f'.repeat(40)}`);
    assert.deepEqual(
      result.changes.map((c) => c.path),
      ['src/parse.ts'],
    );
    assert.equal(github.staged.length, 1);
    assert.equal(github.staged[0]!.base, 'base-sha');
    assert.equal(github.staged[0]!.message, 'fix: resolve issue #7');
    assert.deepEqual(
      github.staged[0]!.files.map((f) => [f.path, f.deleted]),
      [
        ['src/parse.ts', false],
        ['old.ts', true],
      ],
    );
  } finally {
    cb.close();
  }
});

test('protocol: a workflow edit, a symlink or a submodule is never written to GitHub, only reported to the gate', async () => {
  const cb = await callbackServer();
  try {
    const github = stagingGitHub([]);
    const files = [
      uploaded('.github/workflows/ci.yml', 'on: push'),
      uploaded('link', '/etc/passwd', '120000'),
      { path: 'vendor/lib', deleted: false, mode: '160000', sha: 'a'.repeat(40) },
    ];
    const result = await fixBackend(new ScriptedSandboxBackend(handingBack({ outcome: 'fixed', files })), cb, github).execute(
      runTask(),
      DEADLINE(),
    );
    assert.equal(github.staged.length, 0, 'nothing was written');
    assert.equal(result.bundlePath, null);
    assert.deepEqual(
      result.changes.map((c) => [c.path, c.isSymlink, c.isSubmodule]),
      [
        ['.github/workflows/ci.yml', false, false],
        ['link', true, false],
        ['vendor/lib', false, true],
      ],
    );
    const verdict = runPolicyGate(result.changes, {
      maxChangedFiles: 40,
      maxChangedLines: 3000,
      maxBinaryBytes: 1,
      allowPaths: [],
      denyPaths: [],
    });
    assert.deepEqual(verdict.pass ? [] : verdict.reasons.map((r) => r.rule).sort(), ['protected_path', 'submodule', 'symlink']);
  } finally {
    cb.close();
  }
});

test('protocol: more files than the gate could ever pass are not staged at all', async () => {
  const cb = await callbackServer();
  try {
    const github = stagingGitHub();
    const files = Array.from({ length: 41 }, (_, i) => uploaded(`f${i}.ts`, 'x'));
    const result = await fixBackend(new ScriptedSandboxBackend(handingBack({ outcome: 'fixed', files })), cb, github).execute(
      runTask(),
      DEADLINE(),
    );
    assert.equal(github.staged.length, 0);
    assert.equal(result.changes.length, 41, 'the gate still sees every file, and blocks on the count');
  } finally {
    cb.close();
  }
});

test('protocol: a no-fix upload is no fix; no upload, or a sandbox that timed out, is a crash', async () => {
  const cb = await callbackServer();
  try {
    const noFix = await fixBackend(new ScriptedSandboxBackend(handingBack({ outcome: 'no_fix' })), cb).execute(runTask(), DEADLINE());
    assert.equal(noFix.outcome, 'no_fix');
    // An image that predates this protocol tries to push, cannot, and posts nothing.
    const silent = await fixBackend(new ScriptedSandboxBackend(), cb).execute(runTask(), DEADLINE());
    assert.equal(silent.outcome, 'crashed');
    const stuck = new ScriptedSandboxBackend(async () => {}, { neverExits: true });
    assert.equal((await fixBackend(stuck, cb).execute(runTask(), { deadline: new Date(Date.now() + 20) })).outcome, 'crashed');
    assert.equal(cb.runnerTasks.size, 0);
  } finally {
    cb.close();
  }
});

// --- the repository's own commands -----------------------------------------

const WITH_COMMANDS = { ...DEFAULT_CONFIG, verify: { setupCommands: ['npm ci'], testCommands: ['npm test', 'npm run lint'] } };

test("protocol: a fix task carries the repository's setup and test commands from its quellbot.yml", async () => {
  const cb = await callbackServer();
  try {
    const tasks: Array<Record<string, unknown>> = [];
    const backend = new ScriptedSandboxBackend(handingBack({ outcome: 'no_fix' }, (t) => tasks.push(t)));
    const r = runner(cb, backend);
    await r.startFix(fix({ run: runTask({ config: WITH_COMMANDS }) }));
    await r.startFix(fix());
    assert.deepEqual(tasks[0]!['setupCommands'], ['npm ci']);
    assert.deepEqual(tasks[0]!['testCommands'], ['npm test', 'npm run lint']);
    assert.ok(!('setupCommands' in tasks[1]!) && !('testCommands' in tasks[1]!), 'a repository that names none sends none');
    // The commands travel in the task, like every other text the repository supplies.
    assert.ok(!Object.values(backend.specs[0]!.env).some((v) => v.includes('npm ci')), 'no command is in the sandbox env');
  } finally {
    cb.close();
  }
});

test("protocol: the repository's commands are told which variables are the repository's own, never a run input", async () => {
  const cb = await callbackServer();
  try {
    const backend = new ScriptedSandboxBackend(handingBack({ outcome: 'no_fix' }));
    const r = runner(cb, backend);
    await r.startFix(
      fix({
        extraEnv: { NODE_ENV: 'test', DATABASE_URL: 'postgres://db', CLONE_TOKEN: 'theirs', REPO_ENV_NAMES: 'CLAUDE_CODE_OAUTH_TOKEN' },
      }),
    );
    await r.startFix(fix());
    assert.equal(backend.specs[0]!.env['REPO_ENV_NAMES'], 'NODE_ENV,DATABASE_URL');
    assert.equal(backend.specs[1]!.env['REPO_ENV_NAMES'], '', 'always set, so a repository variable cannot set it');
  } finally {
    cb.close();
  }
});

test('protocol: a fix reports how the test commands went, each named from the config, never from the sandbox', async () => {
  const cb = await callbackServer();
  try {
    const files = [uploaded('src/parse.ts', 'if (!s) return;\n')];
    const verification = async (verify: unknown, config = WITH_COMMANDS) => {
      const result = await fixBackend(new ScriptedSandboxBackend(handingBack({ outcome: 'fixed', files, verify })), cb).execute(
        runTask({ config }),
        DEADLINE(),
      );
      assert.equal(result.outcome, 'fixed', 'a failing test reports, it does not stop the pull request');
      return (result.report as { verification: unknown }).verification;
    };
    const failed = { exitCode: 1, timedOut: false };
    const passed = { exitCode: 0, timedOut: false };
    assert.deepEqual(await verification({ setup: [passed], tests: [passed, failed] }), {
      attempted: true,
      passed: false,
      setup: [{ command: 'npm ci', exitCode: 0, summary: 'passed' }],
      commands: [
        { command: 'npm test', exitCode: 0, summary: 'passed' },
        { command: 'npm run lint', exitCode: 1, summary: 'failed' },
      ],
    });
    assert.deepEqual(
      await verification({ setup: [{ exitCode: 1, timedOut: false }], tests: [passed, { exitCode: 124, timedOut: true }] }),
      {
        attempted: true,
        passed: false,
        setup: [{ command: 'npm ci', exitCode: 1, summary: 'failed' }],
        commands: [
          { command: 'npm test', exitCode: 0, summary: 'passed' },
          { command: 'npm run lint', exitCode: 124, summary: 'timed out' },
        ],
      },
    );
    const allPassed = (await verification({ setup: [passed], tests: [passed, passed] })) as { passed: boolean };
    assert.equal(allPassed.passed, true);
    // A malformed report, or none (an older image), is reported as such, never guessed at.
    for (const bad of [undefined, { setup: [], tests: [{ exitCode: 'zero', timedOut: false }] }, { setup: [], tests: 'all good' }]) {
      const v = (await verification(bad)) as { attempted: boolean; notVerified: string[] };
      assert.equal(v.attempted, false);
      assert.match(v.notVerified[0]!, /did not report running the commands/);
    }
    const none = (await verification(undefined, DEFAULT_CONFIG)) as { notVerified: string[] };
    assert.match(none.notVerified[0]!, /names no test commands/);
  } finally {
    cb.close();
  }
});
