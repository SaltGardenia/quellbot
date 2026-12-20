/**
 * scripts/setup.sh writes the one file that holds an install's secrets, so
 * these hold its promises: it never touches a .env that exists, never prints a
 * secret, writes nothing when a check fails, and leaves a file only its owner
 * can read. Docker is a stub on PATH, so no test needs or starts it.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

interface Docker {
  compose?: string;
  running?: boolean;
  arch?: string;
  /** The platforms the published sandbox image has. */
  published?: string[];
}

/** A checkout with the files the script reads, and a stub `docker`. */
function checkout(t: TestContext, docker: Docker = {}) {
  const { compose = '2.39.1', running = true, arch = 'x86_64', published = ['amd64'] } = docker;
  const dir = mkdtempSync(join(tmpdir(), 'quellbot-setup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const f of ['scripts/setup.sh', 'deploy/compose.env.example', 'package.json'])
    cpSync(join(ROOT, f), join(dir, f), { recursive: true });
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const manifest = published.map((a) => `"architecture": "${a}"`).join(' ');
  writeFileSync(
    join(bin, 'docker'),
    `#!/bin/sh
case "$1" in
  compose) echo '${compose}' ;;
  info) ${running ? `[ -n "$2" ] && echo '${arch}'; exit 0` : 'exit 1'} ;;
  manifest) echo '${manifest}' ;;
  *) echo "unexpected: docker $*" >&2; exit 9 ;;
esac
`,
    { mode: 0o755 },
  );
  const run = (...args: string[]) => {
    const r = spawnSync(join(dir, 'scripts/setup.sh'), args, {
      encoding: 'utf8',
      env: { PATH: `${bin}:${process.env['PATH'] ?? ''}` },
    });
    return { code: r.status, out: r.stdout + r.stderr };
  };
  const env = () => readFileSync(join(dir, '.env'), 'utf8');
  return { dir, run, env };
}
const value = (env: string, key: string): string => new RegExp(`^${key}=(.*)$`, 'm').exec(env)?.[1] ?? '';

test('setup: writes a private .env with fresh secrets, and prints none of them', (t) => {
  const c = checkout(t);
  const r = c.run('https://quellbot.example.org/');
  assert.equal(r.code, 0, r.out);

  const env = c.env();
  assert.match(value(env, 'SECRET_KEY'), /^[0-9a-f]{64}$/);
  assert.match(value(env, 'POSTGRES_PASSWORD'), /^[0-9a-f]{48}$/);
  assert.equal(value(env, 'PUBLIC_URL'), 'https://quellbot.example.org', 'without the trailing slash');
  assert.equal(statSync(join(c.dir, '.env')).mode & 0o777, 0o600);
  assert.ok(!r.out.includes(value(env, 'SECRET_KEY')), 'the key is not printed');
  assert.ok(!r.out.includes(value(env, 'POSTGRES_PASSWORD')), 'nor the password');
  assert.match(r.out, /APP_VERSION=v\d+\.\d+\.\d+ docker compose up -d --build/);
  assert.equal(value(env, 'DOMAIN'), 'quellbot.example.org', 'the name Caddy gets a certificate for');
  assert.match(r.out, /APP_VERSION=v\d+\.\d+\.\d+ docker compose --profile https up -d --build/);
  assert.deepEqual(
    readdirSync(c.dir).filter((f) => f.startsWith('.env')),
    ['.env'],
    'no temporary file is left',
  );

  const other = checkout(t);
  other.run();
  assert.notEqual(value(other.env(), 'SECRET_KEY'), value(env, 'SECRET_KEY'), 'each install has its own key');
});

test('setup: a .env that exists is never changed', (t) => {
  const c = checkout(t);
  writeFileSync(join(c.dir, '.env'), 'SECRET_KEY=keep-me\n');
  const r = c.run('https://quellbot.example.org');
  assert.equal(r.code, 1);
  assert.match(r.out, /already exists, so nothing was changed/);
  assert.ok(!r.out.includes('keep-me'));
  assert.equal(c.env(), 'SECRET_KEY=keep-me\n');
});

test('setup: a failed check says what to fix and writes nothing', (t) => {
  const cases: Array<[Docker, string[], RegExp]> = [
    [{ compose: '2.23.3' }, [], /needs 2\.24 or newer/],
    [{ compose: 'v1.29.2' }, [], /needs 2\.24 or newer/],
    [{ running: false }, [], /does not answer/],
    [{}, ['http://quellbot.example.org'], /is not an address like/],
    [{}, ['https://quellbot.example.org/path'], /is not an address like/],
    [{}, ['https://a.example', 'extra'], /one address at most/],
  ];
  for (const [docker, args, message] of cases) {
    const c = checkout(t, docker);
    const r = c.run(...args);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, message);
    assert.ok(!existsSync(join(c.dir, '.env')), String(message));
  }
});

test('setup: newer Compose versions pass', (t) => {
  for (const compose of ['2.24.0', 'v2.24.0-desktop.1', '5.0.1']) assert.equal(checkout(t, { compose }).run().code, 0, compose);
});

test('setup: on ARM it builds the sandbox image only when none is published for it', (t) => {
  const old = checkout(t, { arch: 'aarch64', published: ['amd64'] });
  assert.match(old.run().out, /docker build -t quellbot-sandbox:local sandbox/);
  assert.equal(value(old.env(), 'SANDBOX_IMAGE'), 'quellbot-sandbox:local');

  const now = checkout(t, { arch: 'aarch64', published: ['amd64', 'arm64'] });
  assert.match(now.run().out, /docker pull ghcr\.io\/abdulmunimjemal\/quellbot-sandbox:v/);
  assert.equal(value(now.env(), 'SANDBOX_IMAGE'), '');
});

test('setup: an address with a port is for a proxy of your own, so Caddy is not offered', (t) => {
  const c = checkout(t);
  const r = c.run('https://quellbot.example.org:8443');
  assert.equal(r.code, 0, r.out);
  assert.equal(value(c.env(), 'PUBLIC_URL'), 'https://quellbot.example.org:8443');
  assert.equal(value(c.env(), 'DOMAIN'), '');
  assert.doesNotMatch(r.out, /--profile https/);
});

test('setup: without an address it says how to get one', (t) => {
  const c = checkout(t);
  const r = c.run();
  assert.match(r.out, /Give this machine a public https address/);
  assert.doesNotMatch(r.out, /--profile https/);
  assert.equal(value(c.env(), 'DOMAIN'), '');
  assert.equal(value(c.env(), 'PUBLIC_URL'), 'https://quellbot.example.com', 'the example stays, for you to replace');
});

test('setup: writes nothing when the template has no empty line for a secret', (t) => {
  for (const change of [
    (text: string) => text.replace(/^SECRET_KEY=$/m, 'SECRET_KEY=replace-me'),
    (text: string) => text.replace(/^POSTGRES_PASSWORD=$/m, ''),
    (text: string) => text.replace(/\n/g, '\r\n'),
  ]) {
    const c = checkout(t);
    const template = join(c.dir, 'deploy/compose.env.example');
    const before = readFileSync(template, 'utf8');
    writeFileSync(template, change(before));
    assert.notEqual(readFileSync(template, 'utf8'), before, 'the template was changed');
    const r = c.run();
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /has no empty (SECRET_KEY|POSTGRES_PASSWORD) line, so nothing was written/);
    assert.deepEqual(
      readdirSync(c.dir).filter((f) => f.startsWith('.env')),
      [],
    );
  }
});
