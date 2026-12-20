/**
 * How a fix gets from a runner to a branch without the runner ever holding a
 * token that can write: the runner's read-only clone token, the files the
 * sandbox entrypoint hands back, how the control plane validates them, and
 * how it stages them as a commit no branch points at and moves the branch
 * only when told to (after the policy gate).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInstallationClients } from '../src/adapters/github/installation-client.ts';
import { RestGitHubClient } from '../src/adapters/github/rest-client.ts';
import { parseFixUpload } from '../src/adapters/runner/fix-upload.ts';
import type { FixFile } from '../src/ports/index.ts';
import { callbackServer } from './runner-harness.ts';
import { FixedClock, withFetch } from './helpers.ts';

const b64 = (s: string | Buffer): string => Buffer.from(s).toString('base64');

// --- the runner's token -----------------------------------------------------

test('handback: a runner clones with a read-only token for its one repository; the control plane keeps its own', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const clients = createInstallationClients({
    appId: '1',
    privateKey: privateKey.export({ type: 'pkcs1', format: 'pem' }).toString(),
    clock: new FixedClock(new Date()),
  });
  const minted: Array<{ url: string; body: unknown }> = [];
  await withFetch(
    (url, opts) => {
      minted.push({ url, body: opts.body ? JSON.parse(opts.body) : undefined });
      return new Response(JSON.stringify({ token: `ghs_${minted.length}`, expires_at: '' }), { status: 201 });
    },
    async () => {
      assert.equal(await clients.cloneToken(5, 'app'), 'ghs_1');
      await clients.forRepo(5, 'acme', 'app');
    },
  );
  assert.equal(minted[0]!.url, 'https://api.github.com/app/installations/5/access_tokens');
  assert.deepEqual(minted[0]!.body, { repositories: ['app'], permissions: { contents: 'read' } });
  assert.equal(minted[1]!.body, undefined, "the control plane's own client is not narrowed, and never leaves it");
});

// --- what the control plane accepts ------------------------------------------

test('handback: a well-formed upload is read as files, with modes, contents and deletions', () => {
  const upload = parseFixUpload(
    JSON.stringify({
      outcome: 'fixed',
      files: [
        { path: 'src/a.ts', deleted: false, mode: '100644', content: b64('a\n') },
        { path: 'bin/run', deleted: false, mode: '100755', content: b64('#!/bin/sh\n') },
        { path: 'link', deleted: false, mode: '120000', content: b64('src/a.ts') },
        { path: 'vendor/lib', deleted: false, mode: '160000', sha: 'a'.repeat(40) },
        { path: 'old.ts', deleted: true, mode: '100644' },
      ],
    }),
  );
  assert.ok(upload?.outcome === 'fixed');
  assert.deepEqual(
    upload.files.map((f) => [f.path, f.mode, f.deleted]),
    [
      ['src/a.ts', '100644', false],
      ['bin/run', '100755', false],
      ['link', '120000', false],
      ['vendor/lib', '160000', false],
      ['old.ts', '100644', true],
    ],
  );
  assert.equal((upload.files[0] as Extract<FixFile, { content: Buffer }>).content.toString(), 'a\n');
  assert.deepEqual(parseFixUpload(JSON.stringify({ outcome: 'no_fix' })), { outcome: 'no_fix' });
  assert.deepEqual(parseFixUpload(JSON.stringify({ outcome: 'fixed', files: [] })), { outcome: 'no_fix' }, 'nothing changed is no fix');
});

test('handback: anything else is refused whole, not partly applied', () => {
  const one = (f: Record<string, unknown>): string => JSON.stringify({ outcome: 'fixed', files: [f] });
  const file = { deleted: false, mode: '100644', content: b64('x') };
  for (const raw of [
    'not json',
    JSON.stringify({ outcome: 'pushed' }),
    JSON.stringify({ outcome: 'fixed' }),
    one({ ...file, path: '/etc/passwd' }),
    one({ ...file, path: 'a/../../b' }),
    one({ ...file, path: 'a//b' }),
    one({ ...file, path: './a' }),
    one({ ...file, path: 'sub/.GIT/config' }),
    one({ ...file, path: '' }),
    one({ ...file, path: 'a', mode: '040000' }),
    one({ ...file, path: 'a', content: 'not base64!' }),
    one({ path: 'm', deleted: false, mode: '160000', sha: 'HEAD' }),
    JSON.stringify({
      outcome: 'fixed',
      files: [
        { ...file, path: 'a' },
        { ...file, path: 'a' },
      ],
    }),
    JSON.stringify({ outcome: 'fixed', files: Array.from({ length: 1001 }, (_, i) => ({ ...file, path: `f${i}` })) }),
  ]) {
    assert.equal(parseFixUpload(raw), null, raw.slice(0, 80));
  }
});

// --- the sandbox's side --------------------------------------------------------

const hasTools = (() => {
  try {
    execFileSync('bash', ['-c', 'command -v jq && command -v git && command -v base64 && command -v curl'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

test('handback: the entrypoint hands back every change against the base, its own commits included', {
  skip: !hasTools && 'needs bash, git, jq, curl',
}, async () => {
  const entrypoint = readFileSync(new URL('../sandbox/entrypoint.sh', import.meta.url), 'utf8');
  const fail = /^fail\(\) \{.*\}$/m.exec(entrypoint)?.[0];
  const handBack = /^post_fix\(\) \{[\s\S]*?^echo "QUELLBOT_RESULT=fixed"$/m.exec(entrypoint)?.[0];
  assert.ok(fail && handBack, 'no hand-back block in sandbox/entrypoint.sh');

  const scratch = mkdtempSync(join(tmpdir(), 'quellbot-handback-'));
  const repo = join(scratch, 'repo');
  mkdirSync(repo);
  const git = (...args: string[]): string =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: repo, encoding: 'utf8' }).trim();
  const cb = await callbackServer();
  try {
    git('init', '-q');
    writeFileSync(join(repo, 'a.txt'), 'one\n');
    writeFileSync(join(repo, 'gone.txt'), 'bye\n');
    writeFileSync(join(repo, 'keep.txt'), 'same\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
    const base = git('rev-parse', 'HEAD');

    // What an agent might leave: an edit it committed itself, then uncommitted
    // work of every kind.
    writeFileSync(join(repo, 'a.txt'), 'two\n');
    git('commit', '-q', '-am', 'agent commit');
    unlinkSync(join(repo, 'gone.txt'));
    writeFileSync(join(repo, 'run.sh'), '#!/bin/sh\necho hi\n');
    chmodSync(join(repo, 'run.sh'), 0o755);
    symlinkSync('a.txt', join(repo, 'link'));
    writeFileSync(join(repo, 'img.bin'), Buffer.from([0, 1, 2, 255]));
    writeFileSync(join(repo, 'with space.txt'), 'spaced\n');

    const slot = cb.runnerTasks.createFix({ lane: 'claude', model: 'claude-sonnet-5', prompt: 'p', maxTurns: 40 }, 10_000);
    // The sandbox keeps its upload under /work; here it goes to a scratch dir.
    assert.ok(handBack.includes('UPLOAD=/work/upload\n'));
    const script = handBack.replace('UPLOAD=/work/upload\n', `UPLOAD=${join(scratch, 'upload')}\n`);
    // Asynchronously: the callback server answering the upload is this process.
    const { stdout } = await promisify(execFile)(
      'bash',
      ['-c', `set -uo pipefail\n${fail}\nBASE_SHA="$1"\nDIFF_BASE="$1"\nSETUP_COMMANDS='[]'\nTEST_COMMANDS='[]'\n${script}`, '_', base],
      {
        cwd: repo,
        encoding: 'utf8',
        env: { PATH: process.env['PATH'] ?? '', RESULT_URL: `${cb.base}/runner/fix/${slot.id}?token=${slot.token}` },
      },
    );
    assert.match(stdout, /QUELLBOT_RESULT=fixed/);
    const upload = await slot.wait;
    assert.ok(upload?.outcome === 'fixed');
    const byPath = new Map(upload.files.map((f) => [f.path, f]));
    assert.deepEqual([...byPath.keys()].sort(), ['a.txt', 'gone.txt', 'img.bin', 'link', 'run.sh', 'with space.txt']);
    const content = (p: string): Buffer => (byPath.get(p) as Extract<FixFile, { content: Buffer }>).content;
    assert.equal(content('a.txt').toString(), 'two\n', "the agent's own commit is part of the change");
    assert.deepEqual(byPath.get('gone.txt'), { path: 'gone.txt', deleted: true, mode: '100644' });
    assert.equal(byPath.get('run.sh')!.mode, '100755');
    assert.equal(byPath.get('link')!.mode, '120000');
    assert.equal(content('link').toString(), 'a.txt');
    assert.deepEqual([...content('img.bin')], [0, 1, 2, 255]);
    assert.equal(content('with space.txt').toString(), 'spaced\n');
  } finally {
    cb.close();
    rmSync(scratch, { recursive: true, force: true });
  }
});

// --- the control plane's side ------------------------------------------------

test('handback: staging writes one commit on the base with no branch, and reads its diff back from GitHub', async () => {
  const BASE = 'b'.repeat(40);
  const calls: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [];
  const replies: Record<string, unknown> = {
    'GET /repos/acme/app/commits/base-ref': { sha: BASE, commit: { tree: { sha: 't'.repeat(40) } } },
    'POST /repos/acme/app/git/blobs': { sha: '1'.repeat(40) },
    'POST /repos/acme/app/git/trees': { sha: '2'.repeat(40) },
    'POST /repos/acme/app/git/commits': { sha: '3'.repeat(40) },
    [`GET /repos/acme/app/compare/${BASE}...${'3'.repeat(40)}`]: {
      files: [
        { filename: 'src/a.ts', status: 'modified', additions: 1, deletions: 1, patch: '@@ -1 +1 @@\n-one\n+two' },
        { filename: 'img.bin', status: 'added', additions: 0, deletions: 0 },
        { filename: 'old.ts', status: 'removed', additions: 0, deletions: 3, patch: '@@ -1,3 +0,0 @@' },
      ],
    },
  };
  const gh = new RestGitHubClient({ owner: 'acme', repo: 'app', token: 't', log: () => {} });
  let staged: Awaited<ReturnType<RestGitHubClient['stageCommit']>> | undefined;
  await withFetch(
    (url, opts) => {
      const method = opts.method ?? 'GET';
      const path = url.replace('https://api.github.com', '');
      calls.push({ method, path, ...(opts.body ? { body: JSON.parse(opts.body) } : {}) });
      const reply = replies[`${method} ${path}`];
      return reply ? new Response(JSON.stringify(reply), { status: 201 }) : new Response('{}', { status: 404 });
    },
    async () => {
      staged = await gh.stageCommit({
        base: 'base-ref',
        message: 'fix: resolve issue #7',
        files: [
          { path: 'src/a.ts', deleted: false, mode: '100644', content: Buffer.from('two\n') },
          { path: 'img.bin', deleted: false, mode: '100644', content: Buffer.from([0, 1, 2, 255]) },
          { path: 'old.ts', deleted: true, mode: '100644' },
        ],
      });
    },
  );
  assert.equal(staged!.sha, '3'.repeat(40));
  const tree = calls.find((c) => c.path.endsWith('/git/trees'))!.body!;
  assert.equal(tree['base_tree'], 't'.repeat(40));
  assert.deepEqual(tree['tree'], [
    { path: 'src/a.ts', mode: '100644', type: 'blob', content: 'two\n' },
    { path: 'img.bin', mode: '100644', type: 'blob', sha: '1'.repeat(40) },
    { path: 'old.ts', mode: '100644', type: 'blob', sha: null },
  ]);
  assert.deepEqual(calls.find((c) => c.path.endsWith('/git/blobs'))!.body, {
    content: b64(Buffer.from([0, 1, 2, 255])),
    encoding: 'base64',
  });
  assert.deepEqual(calls.find((c) => c.path.endsWith('/git/commits'))!.body, {
    message: 'fix: resolve issue #7',
    tree: '2'.repeat(40),
    parents: [BASE],
  });
  assert.ok(!calls.some((c) => c.path.includes('/git/refs')), 'staging moves no branch');
  assert.deepEqual(
    staged!.changes.map((c) => [c.path, c.isBinary, c.newSize, c.addedLines]),
    [
      ['src/a.ts', false, 4, ['two']],
      ['img.bin', true, 4, []],
      ['old.ts', false, 0, []],
    ],
  );
});

test('handback: publishing points the branch at the staged commit, creating or replacing it', async () => {
  const sha = 'c'.repeat(40);
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const gh = new RestGitHubClient({ owner: 'acme', repo: 'app', token: 't', log: () => {} });
  await withFetch(
    (url, opts) => {
      const method = opts.method ?? 'GET';
      calls.push({ method, path: url.replace('https://api.github.com', ''), body: opts.body ? JSON.parse(opts.body) : undefined });
      // The branch exists from an earlier attempt, so creating it fails.
      return method === 'POST' ? new Response('{"message":"Reference already exists"}', { status: 422 }) : new Response('{}');
    },
    async () => {
      assert.deepEqual(await gh.pushBranch({ repoId: 1n, branch: 'quellbot/issue-7', bundlePath: `commit://${sha}`, baseSha: 'b' }), {
        headSha: sha,
      });
      await assert.rejects(
        gh.pushBranch({ repoId: 1n, branch: 'quellbot/issue-7', bundlePath: 'remote://quellbot/issue-7', baseSha: 'b' }),
      );
    },
  );
  assert.deepEqual(calls, [
    { method: 'POST', path: '/repos/acme/app/git/refs', body: { ref: 'refs/heads/quellbot/issue-7', sha } },
    { method: 'PATCH', path: '/repos/acme/app/git/refs/heads/quellbot/issue-7', body: { sha, force: true } },
  ]);
});
