/**
 * The repository's own commands in the sandbox (verify.setupCommands and
 * verify.testCommands from its quellbot.yml), from the entrypoint itself: the
 * environment they run with, how each one is run, limited and reported, and
 * how a fix hands the agent's change back without what setup generated, with
 * the test results next to it. The report is then read the way the control
 * plane reads it, so the two sides agree.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verificationOf } from '../src/adapters/runner/fix-backend.ts';
import { callbackServer } from './runner-harness.ts';

const entrypoint = readFileSync(new URL('../sandbox/entrypoint.sh', import.meta.url), 'utf8');
const fn = (name: string): string => {
  const body = new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}$`, 'm').exec(entrypoint)?.[0];
  assert.ok(body, `no ${name}() in sandbox/entrypoint.sh`);
  return body;
};

const has = (cmd: string): boolean => spawnSync('bash', ['-c', `command -v ${cmd}`], { stdio: 'ignore' }).status === 0;
const hasTools = has('jq') && has('git') && has('curl') && has('base64');
const hasTimeout = has('timeout');
const NEEDS = { skip: !hasTools && 'needs bash, jq, git, curl' };

/** A scratch directory with a checkout in it, and a `timeout` stand-in where the system has none. */
function scratch(): { dir: string; repo: string; path: string; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'quellbot-commands-'));
  const repo = join(dir, 'repo');
  const bin = join(dir, 'bin');
  mkdirSync(repo);
  mkdirSync(bin);
  // Only the time-limit test needs the real one; the others just run the command.
  if (!hasTimeout) {
    writeFileSync(join(bin, 'timeout'), '#!/usr/bin/env bash\n[ "$1" = -k ] && shift 2\nshift\nexec "$@"\n');
    chmodSync(join(bin, 'timeout'), 0o755);
  }
  return { dir, repo, path: `${bin}:${process.env['PATH'] ?? ''}`, done: () => rmSync(dir, { recursive: true, force: true }) };
}

/** The entrypoint's settings for the commands, pointed at a scratch checkout. */
function settings(dir: string, repo: string, over: { limit?: number; logBytes?: number } = {}): string {
  return [
    `CMD_LIMIT_S=${over.limit ?? 300}`,
    `CMD_LOG_BYTES=${over.logBytes ?? 8000}`,
    `CMD_DIR=${repo}`,
    `CMD_LOG=${join(dir, 'command.log')}`,
    'RUN_ENV=()',
    `STARTED_AT="\${STARTED_AT:-$(date +%s)}"`,
  ].join('\n');
}

/** Run one list of commands the way the entrypoint does, through the command environment. */
function run(
  s: ReturnType<typeof scratch>,
  phase: 'setup' | 'test',
  commands: string[],
  opts: { env?: Record<string, string>; limit?: number; logBytes?: number } = {},
): { results: Array<{ exitCode: number; timedOut: boolean }>; log: string } {
  const script = [
    'set -uo pipefail',
    settings(s.dir, s.repo, opts),
    fn('command_env'),
    fn('run_commands'),
    fn('use_command_env'),
    'use_command_env',
    'run_commands "$1" "$2" 60',
  ].join('\n');
  const r = spawnSync('bash', ['-c', script, '_', phase, JSON.stringify(commands)], {
    encoding: 'utf8',
    env: { PATH: s.path, HOME: s.dir, ...opts.env },
    timeout: 30_000,
  });
  assert.equal(r.status, 0, r.stderr);
  return { results: JSON.parse(r.stdout) as Array<{ exitCode: number; timedOut: boolean }>, log: r.stderr };
}

const ok = { exitCode: 0, timedOut: false };

/** The entrypoint's hand-back of a fix, as it runs after the agent, with its upload kept under `dir`. */
function handBack(dir: string): string {
  const fail = /^fail\(\) \{.*\}$/m.exec(entrypoint)?.[0];
  const block = /^post_fix\(\) \{[\s\S]*?^echo "QUELLBOT_RESULT=fixed"$/m.exec(entrypoint)?.[0];
  assert.ok(fail && block && block.includes('UPLOAD=/work/upload\n'), 'no hand-back block in sandbox/entrypoint.sh');
  return `${fail}\n${block.replace('UPLOAD=/work/upload\n', `UPLOAD=${join(dir, 'upload')}\n`)}`;
}

test('sandbox commands: each runs in bash from the checkout, and reports its exit status', NEEDS, () => {
  const s = scratch();
  try {
    writeFileSync(join(s.repo, 'marker'), '');
    const { results, log } = run(s, 'test', ['test -f marker', 'echo "from the test"; exit 3', '[[ -n "$BASH_VERSION" ]]']);
    assert.deepEqual(results, [ok, { exitCode: 3, timedOut: false }, ok]);
    assert.match(log, /from the test/, 'the output reaches the sandbox log');
    assert.match(log, /verify: test command 2 of 3 exited 3/);
  } finally {
    s.done();
  }
});

test('sandbox commands: setup stops at its first failure; every test command runs', NEEDS, () => {
  const s = scratch();
  try {
    assert.deepEqual(run(s, 'setup', ['true', 'exit 2', 'touch later']).results, [ok, { exitCode: 2, timedOut: false }]);
    assert.ok(!existsSync(join(s.repo, 'later')), 'the setup command after a failure did not run');
    assert.deepEqual(run(s, 'test', ['exit 1', 'touch later']).results, [{ exitCode: 1, timedOut: false }, ok]);
    assert.ok(existsSync(join(s.repo, 'later')));
  } finally {
    s.done();
  }
});

test("sandbox commands: a command never sees the run's credential, clone token or callback URLs", NEEDS, () => {
  const s = scratch();
  try {
    const secrets = {
      ANTHROPIC_API_KEY: ['sk', 'ant', 'api03', 'test'].join('-'),
      CLAUDE_CODE_OAUTH_TOKEN: ['sk', 'ant', 'oat01', 'test'].join('-'),
      CODEX_AUTH_SECRET: 'codex-secret',
      CLONE_TOKEN: 'ghs_secret',
      TASK_URL: 'http://cp/runner/task/1?token=secret',
      RESULT_URL: 'http://cp/runner/fix/1?token=secret',
      CODEX_WRITEBACK_URL: 'http://cp/runner/codex-auth/1?token=secret',
    };
    run(s, 'test', ['env > env.txt'], {
      env: {
        ...secrets,
        NODE_ENV: 'test',
        HTTPS_PROXY: 'http://127.0.0.1:3128',
        NO_PROXY: 'localhost',
        // A repository variable list that names secrets, or something that is not a name, gets nothing for them.
        REPO_ENV_NAMES: 'NODE_ENV,ANTHROPIC_API_KEY,CLONE_TOKEN,TASK_URL,bad-name,UNSET_ONE',
      },
    });
    const seen = readFileSync(join(s.repo, 'env.txt'), 'utf8');
    for (const value of Object.values(secrets)) assert.ok(!seen.includes(value), `${value} reached the command`);
    for (const line of ['NODE_ENV=test', 'CI=true', 'HTTPS_PROXY=http://127.0.0.1:3128', 'NO_PROXY=localhost', `HOME=${s.dir}`])
      assert.match(seen, new RegExp(`^${line.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}$`, 'm'), line);
    assert.doesNotMatch(seen, /^UNSET_ONE=/m);
    assert.doesNotMatch(seen, /^REPO_ENV_NAMES=/m);
  } finally {
    s.done();
  }
});

test('sandbox commands: only the last of a long output reaches the log', NEEDS, () => {
  const s = scratch();
  try {
    const { results, log } = run(s, 'test', ['head -c 200000 /dev/zero | tr "\\0" x; echo; echo THE-END'], { logBytes: 300 });
    assert.deepEqual(results, [ok]);
    assert.match(log, /THE-END/);
    assert.ok(log.length < 1000, `the log took ${log.length} bytes`);
    assert.ok(!existsSync(join(s.dir, 'command.log')), 'the captured output is removed');
  } finally {
    s.done();
  }
});

test('sandbox commands: a process a command leaves running does not hold the run up', NEEDS, () => {
  const s = scratch();
  try {
    const started = Date.now();
    assert.deepEqual(run(s, 'setup', ['sleep 20 & echo $! > left-running.pid']).results, [ok]);
    assert.ok(Date.now() - started < 10_000, 'the run moved on without waiting for it');
  } finally {
    // Only the process this test started: other tests may be sleeping too.
    const pid = Number(readFileSync(join(s.repo, 'left-running.pid'), 'utf8'));
    if (pid > 0) spawnSync('kill', [String(pid)]);
    s.done();
  }
});

test('sandbox commands: one past its own limit, or with no wall clock left, is reported as timed out', {
  skip: (!hasTools && 'needs bash, jq, git, curl') || (!hasTimeout && 'needs GNU timeout'),
}, () => {
  const s = scratch();
  try {
    const started = Date.now();
    assert.deepEqual(run(s, 'test', ['sleep 20', 'true'], { limit: 1 }).results, [{ exitCode: 124, timedOut: true }, ok]);
    assert.ok(Date.now() - started < 15_000, 'it was cut off at its limit');
    // The wall clock is already spent: nothing starts.
    const late = run(s, 'test', ['touch started'], { env: { TIME_LIMIT_S: '30', STARTED_AT: String(Math.floor(Date.now() / 1000) - 60) } });
    assert.deepEqual(late.results, [{ exitCode: 124, timedOut: true }]);
    assert.ok(!existsSync(join(s.repo, 'started')));
    assert.match(late.log, /not started: no time left/);
  } finally {
    s.done();
  }
});

test("sandbox hand-back: setup's leftovers stay out of the change, and the test results travel with it", NEEDS, async () => {
  const s = scratch();
  const git = (...args: string[]): string =>
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: s.repo, encoding: 'utf8' }).stdout.trim();
  const cb = await callbackServer();
  try {
    git('init', '-q');
    writeFileSync(join(s.repo, '.gitignore'), 'node_modules/\n');
    writeFileSync(join(s.repo, 'a.txt'), 'one\n');
    writeFileSync(join(s.repo, 'lock.txt'), 'pinned\n');
    writeFileSync(join(s.repo, 'gone.txt'), 'bye\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
    const base = git('rev-parse', 'HEAD');

    const verify = {
      setupCommands: ['mkdir -p gen node_modules && echo built > gen/out.txt && echo dep > node_modules/x && echo rewritten > lock.txt'],
      testCommands: ['grep -q two a.txt', 'echo junk > junk.txt; exit 1'],
    };
    const slot = cb.runnerTasks.createFix({ lane: 'claude', model: 'm', prompt: 'p', maxTurns: 40, ...verify }, 10_000);
    const script = [
      'set -uo pipefail',
      settings(s.dir, s.repo),
      fn('command_env'),
      fn('run_commands'),
      fn('use_command_env'),
      fn('setup_tree'),
      'BASE_SHA="$1"',
      'SETUP_COMMANDS="$2"',
      'TEST_COMMANDS="$3"',
      // Setup, as the entrypoint runs it when the sandbox started unprivileged.
      'use_command_env',
      'SETUP_RESULTS="$(run_commands setup "$SETUP_COMMANDS" 120)"',
      'DIFF_BASE="$(setup_tree)"',
      // The agent: an edit, a deletion of a real file, and one of something setup made.
      'echo two > a.txt && rm gone.txt gen/out.txt',
      handBack(s.dir),
    ].join('\n');
    const { stdout } = await promisify(execFile)(
      'bash',
      ['-c', script, '_', base, JSON.stringify(verify.setupCommands), JSON.stringify(verify.testCommands)],
      {
        cwd: s.repo,
        encoding: 'utf8',
        env: { PATH: s.path, HOME: s.dir, RESULT_URL: `${cb.base}/runner/fix/${slot.id}?token=${slot.token}` },
      },
    );
    assert.match(stdout, /QUELLBOT_RESULT=fixed/);
    const upload = await slot.wait;
    assert.ok(upload?.outcome === 'fixed');
    assert.deepEqual(
      upload.files.map((f) => [f.path, f.deleted]),
      [
        ['a.txt', false],
        ['gone.txt', true],
      ],
      'not what setup generated or rewrote, and not what the tests wrote',
    );
    assert.deepEqual(upload.verify, { setup: [ok], tests: [ok, { exitCode: 1, timedOut: false }] });
    assert.deepEqual(verificationOf(verify, upload.verify), {
      attempted: true,
      passed: false,
      setup: [{ command: verify.setupCommands[0], exitCode: 0, summary: 'passed' }],
      commands: [
        { command: 'grep -q two a.txt', exitCode: 0, summary: 'passed' },
        { command: 'echo junk > junk.txt; exit 1', exitCode: 1, summary: 'failed' },
      ],
    });
    assert.ok(!existsSync(join(s.repo, '.git', 'quellbot-setup.index')), 'the scratch index is gone');
  } finally {
    cb.close();
    s.done();
  }
});

test('sandbox hand-back: a run with no repository commands sends no verify report', NEEDS, async () => {
  const s = scratch();
  const git = (...args: string[]): string =>
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: s.repo, encoding: 'utf8' }).stdout.trim();
  const cb = await callbackServer();
  try {
    git('init', '-q');
    writeFileSync(join(s.repo, 'a.txt'), 'one\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
    const slot = cb.runnerTasks.createFix({ lane: 'claude', model: 'm', prompt: 'p', maxTurns: 40 }, 10_000);
    const script = [
      'set -uo pipefail',
      'BASE_SHA="$1"',
      'DIFF_BASE="$1"',
      "SETUP_COMMANDS='[]'",
      "TEST_COMMANDS='[]'",
      'echo two > a.txt',
      handBack(s.dir),
    ].join('\n');
    await promisify(execFile)('bash', ['-c', script, '_', git('rev-parse', 'HEAD')], {
      cwd: s.repo,
      encoding: 'utf8',
      env: { PATH: s.path, RESULT_URL: `${cb.base}/runner/fix/${slot.id}?token=${slot.token}` },
    });
    const upload = await slot.wait;
    assert.ok(upload?.outcome === 'fixed');
    assert.equal(upload.verify, undefined);
  } finally {
    cb.close();
    s.done();
  }
});
