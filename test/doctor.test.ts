/**
 * `quellbot doctor`: every check, driven with fakes for GitHub, Postgres,
 * Docker and Fly, asserting what the operator is told.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { APP_EVENTS, APP_PERMISSIONS } from '../src/adapters/github/app-manifest.ts';
import type { HookDelivery } from '../src/adapters/github/app-auth.ts';
import { type Check, type DoctorDb, type DoctorDeps, type DoctorGitHub, exitCodeFor, renderReport, runDoctor } from '../src/cli/doctor.ts';
import type { Migration } from '../src/db/migrate.ts';
import { encryptSecret } from '../src/shared/crypto.ts';

const PEM = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
const SECRET_KEY = 'k'.repeat(64);
const NOW = new Date('2026-10-01T12:00:00Z');

const MIGRATIONS: Migration[] = [
  { version: 1, name: '0001_initial', sql: '' },
  { version: 2, name: '0002_next', sql: '' },
];

/** A complete, healthy Docker Compose style environment. */
const GOOD_ENV: Record<string, string> = {
  PUBLIC_URL: 'https://quellbot.acme.dev',
  SECRET_KEY,
  GITHUB_WEBHOOK_SECRET: 'w'.repeat(40),
  DATABASE_URL: 'postgres://quellbot:pw@postgres:5432/quellbot',
  GITHUB_APP_ID: '4242',
  GITHUB_APP_SLUG: 'acme-quellbot',
  GITHUB_APP_PRIVATE_KEY: PEM.replace(/\n/g, '\\n'),
  GITHUB_APP_CLIENT_ID: 'Iv1.abc',
  GITHUB_OAUTH_CLIENT_SECRET: 'cs',
  RUNNER_BACKEND: 'docker',
  RUNNER_CALLBACK_URL: 'http://quellbot:8080',
};

const delivery = (status_code: number, minutesAgo: number, event = 'issues'): HookDelivery => ({
  id: minutesAgo,
  delivered_at: new Date(NOW.getTime() - minutesAgo * 60_000).toISOString(),
  event,
  status: status_code === 200 ? 'OK' : 'Invalid HTTP Response: 502',
  status_code,
});

function fakeGitHub(over: Partial<DoctorGitHub> = {}): DoctorGitHub {
  return {
    app: async () => ({
      id: 4242,
      slug: 'acme-quellbot',
      name: 'acme quellbot',
      owner: { login: 'acme', type: 'Organization' },
      permissions: { ...APP_PERMISSIONS },
      events: [...APP_EVENTS],
    }),
    installations: async () => [{ id: 1, account: { login: 'acme', type: 'Organization' }, repository_selection: 'all' }],
    hookConfig: async () => ({ url: 'https://quellbot.acme.dev/webhooks/github' }),
    deliveries: async () => [delivery(202, 3), delivery(202, 30)],
    ...over,
  };
}

interface FakeTables {
  version?: number;
  migrated?: Array<{ version: number; name: string }> | null;
  credentials?: Array<{ lane: string; c: string }>;
  fly?: number;
}

function fakeDb(t: FakeTables = {}): DoctorDb {
  return {
    async query(text) {
      if (text.includes('server_version_num')) return [{ v: t.version ?? 160004 }];
      if (text.includes('to_regclass')) return [{ m: t.migrated !== null, r: t.migrated !== null }];
      if (text.includes('from schema_migrations')) return t.migrated ?? [];
      if (text.includes('account_credentials')) return t.credentials ?? [];
      if (text.includes('from account_fly')) return [{ n: t.fly ?? 0 }];
      throw new Error(`unexpected query: ${text}`);
    },
    close: async () => {},
  };
}

function doctor(over: Partial<DoctorDeps> & { tables?: FakeTables } = {}): Promise<Check[]> {
  const { tables, ...rest } = over;
  return runDoctor({
    env: GOOD_ENV,
    github: fakeGitHub(),
    openDb: () =>
      fakeDb({
        migrated: [
          { version: 1, name: '0001_initial' },
          { version: 2, name: '0002_next' },
        ],
        ...tables,
      }),
    dockerUnreachable: async () => null,
    dockerImagePresent: async () => true,
    verifyFly: async () => ({ ok: true, detail: 'Connected to Fly app "sandbox".' }),
    migrations: MIGRATIONS,
    now: () => NOW,
    ...rest,
  });
}

const find = (checks: Check[], name: string): Check => {
  const c = checks.find((x) => x.name === name);
  assert.ok(c, `a "${name}" check`);
  return c;
};

test('doctor: a healthy Compose deployment passes every check and exits 0', async () => {
  const checks = await doctor({
    tables: {
      migrated: [
        { version: 1, name: '0001_initial' },
        { version: 2, name: '0002_next' },
      ],
      credentials: [{ lane: 'claude', c: encryptSecret('sk-ant-oat01-x', SECRET_KEY) }],
    },
  });
  const notPass = checks.filter((c) => c.status !== 'pass');
  assert.deepEqual(notPass, []);
  assert.equal(exitCodeFor(checks), 0);
  assert.match(find(checks, 'Installations').detail, /@acme \(all repos\)/);
});

// Built at run time so no scanner mistakes the fixture for a real token.
const FAKE_TOKEN = ['sk', 'ant', 'oat01', 'x'.repeat(12)].join('-');

test('doctor: never prints a secret value', async () => {
  const checks = await doctor({ env: { ...GOOD_ENV, MODEL_CREDENTIAL: FAKE_TOKEN } });
  const text = renderReport(checks, { color: false, version: 'dev', publicUrl: GOOD_ENV['PUBLIC_URL']! });
  for (const secret of [SECRET_KEY, GOOD_ENV['GITHUB_WEBHOOK_SECRET']!, FAKE_TOKEN, 'BEGIN RSA', 'cs\n']) {
    assert.ok(!text.includes(secret), `the report does not contain ${secret.slice(0, 12)}`);
  }
});

test('doctor: an empty environment fails each required setting and points at the App setup', async () => {
  const checks = await runDoctor({ env: {}, migrations: MIGRATIONS, now: () => NOW });
  for (const name of [
    'PUBLIC_URL',
    'SECRET_KEY',
    'GITHUB_WEBHOOK_SECRET',
    'DATABASE_URL',
    'GITHUB_APP_ID',
    'GITHUB_APP_PRIVATE_KEY',
    'Console sign-in',
  ]) {
    assert.equal(find(checks, name).status, 'fail', name);
  }
  assert.match(find(checks, 'GITHUB_APP_ID').fix ?? '', /\/setup\/github-app/);
  assert.equal(find(checks, 'Credentials').status, 'skip');
  assert.equal(exitCodeFor(checks), 1);
});

test('doctor: weak or reused secrets and an http PUBLIC_URL are warnings', async () => {
  const checks = await doctor({ env: { ...GOOD_ENV, PUBLIC_URL: 'http://localhost:8080', SECRET_KEY: 'short' } });
  assert.equal(find(checks, 'PUBLIC_URL').status, 'warn');
  assert.match(find(checks, 'PUBLIC_URL').detail, /cannot deliver webhooks/);
  assert.equal(find(checks, 'SECRET_KEY').status, 'warn');
  const shared = await doctor({ env: { ...GOOD_ENV, SECRET_KEY: GOOD_ENV['GITHUB_WEBHOOK_SECRET']! } });
  assert.match(find(shared, 'SECRET_KEY').detail, /equals GITHUB_WEBHOOK_SECRET/);
});

test('doctor: a private key that is not a key fails before calling GitHub', async () => {
  let called = false;
  const checks = await doctor({
    env: { ...GOOD_ENV, GITHUB_APP_PRIVATE_KEY: 'not a key' },
    github: fakeGitHub({
      app: async () => {
        called = true;
        throw new Error('no');
      },
    }),
  });
  assert.equal(find(checks, 'GITHUB_APP_PRIVATE_KEY').status, 'fail');
  assert.equal(find(checks, 'GITHUB_APP_PRIVATE_KEY').detail, 'must be a PEM private key');
  assert.equal(called, false);
});

test('doctor: database problems: unreachable, old Postgres, pending, newer and empty schemas', async () => {
  const down = await doctor({
    openDb: () => ({
      query: async () => {
        throw new Error('connect ECONNREFUSED 10.0.0.5:5432');
      },
      close: async () => {},
    }),
  });
  assert.equal(find(down, 'Connection').status, 'fail');
  assert.match(find(down, 'Connection').detail, /ECONNREFUSED/);

  const old = await doctor({ tables: { version: 150004 } });
  assert.equal(find(old, 'Connection').status, 'warn');

  const pending = await doctor({ tables: { migrated: [{ version: 1, name: '0001_initial' }] } });
  assert.equal(find(pending, 'Migrations').status, 'warn');
  assert.match(find(pending, 'Migrations').detail, /0002_next/);

  const newer = await doctor({
    tables: {
      migrated: [
        { version: 1, name: '0001_initial' },
        { version: 2, name: '0002_next' },
        { version: 3, name: '0003_future' },
      ],
    },
  });
  assert.equal(find(newer, 'Migrations').status, 'fail');
  assert.match(find(newer, 'Migrations').fix ?? '', /restore the backup/);

  const fresh = await doctor({ tables: { migrated: null } });
  assert.equal(find(fresh, 'Migrations').status, 'warn');
  assert.match(find(fresh, 'Migrations').detail, /empty database/);
});

test('doctor: an App with the wrong id, missing permissions or events, or no installs', async () => {
  const wrong = await doctor({
    github: fakeGitHub({
      app: async () => ({ id: 1, slug: 'acme-quellbot', name: 'x', permissions: { ...APP_PERMISSIONS }, events: [...APP_EVENTS] }),
    }),
  });
  assert.equal(find(wrong, 'Credentials').status, 'fail');

  const thin = await doctor({
    github: fakeGitHub({
      app: async () => ({
        id: 4242,
        slug: 'other',
        name: 'x',
        permissions: { contents: 'read', metadata: 'read', workflows: 'write' },
        events: ['issues'],
      }),
      installations: async () => [],
    }),
  });
  assert.equal(find(thin, 'Permissions').status, 'fail');
  assert.match(find(thin, 'Permissions').detail, /contents: write/);
  assert.equal(find(thin, 'Events').status, 'fail');
  assert.match(find(thin, 'Events').detail, /workflow_run/);
  assert.equal(find(thin, 'No workflows permission').status, 'warn');
  assert.equal(find(thin, 'GITHUB_APP_SLUG').status, 'warn');
  assert.equal(find(thin, 'Installations').status, 'warn');

  const noEmail = await doctor({
    github: fakeGitHub({
      app: async () => {
        const { email_addresses: _, ...repo } = APP_PERMISSIONS;
        return { id: 4242, slug: 'acme-quellbot', name: 'x', permissions: repo, events: [...APP_EVENTS] };
      },
    }),
  });
  assert.equal(find(noEmail, 'Permissions').status, 'warn');
});

test('doctor: GitHub refusing the App fails the credentials and skips webhooks', async () => {
  const checks = await doctor({
    github: fakeGitHub({
      app: async () => {
        throw new Error('GitHub GET /app -> 401: A JSON web token could not be decoded');
      },
    }),
  });
  assert.equal(find(checks, 'Credentials').status, 'fail');
  assert.equal(find(checks, 'Delivery').status, 'skip');
});

test('doctor: webhook delivery health', async () => {
  const elsewhere = await doctor({ github: fakeGitHub({ hookConfig: async () => ({ url: 'https://old.example.com/webhooks/github' }) }) });
  assert.equal(find(elsewhere, 'Webhook URL').status, 'fail');

  const none = await doctor({ github: fakeGitHub({ deliveries: async () => [] }) });
  assert.equal(find(none, 'Recent deliveries').status, 'warn');

  const lastFailed = await doctor({ github: fakeGitHub({ deliveries: async () => [delivery(502, 2), delivery(202, 60)] }) });
  assert.equal(find(lastFailed, 'Recent deliveries').status, 'fail');
  assert.match(find(lastFailed, 'Recent deliveries').detail, /2m ago/);

  const badSecret = await doctor({ github: fakeGitHub({ deliveries: async () => [delivery(401, 2)] }) });
  assert.match(find(badSecret, 'Recent deliveries').fix ?? '', /GITHUB_WEBHOOK_SECRET/);

  const someFailed = await doctor({ github: fakeGitHub({ deliveries: async () => [delivery(202, 1), delivery(502, 90)] }) });
  assert.equal(find(someFailed, 'Recent deliveries').status, 'warn');
});

test('doctor: the Docker runner needs the socket, a usable callback URL and ideally the image', async () => {
  const noSocket = await doctor({ dockerUnreachable: async () => 'connect EACCES /var/run/docker.sock' });
  assert.equal(find(noSocket, 'Docker').status, 'fail');
  assert.match(find(noSocket, 'Docker').fix ?? '', /DOCKER_GID/);

  const noImage = await doctor({ dockerImagePresent: async () => false });
  assert.equal(find(noImage, 'Sandbox image').status, 'warn');
  assert.match(find(noImage, 'Sandbox image').fix ?? '', /docker pull/);

  const badCallback = await doctor({ env: { ...GOOD_ENV, RUNNER_CALLBACK_URL: 'http://quellbot.acme.dev:8080' } });
  assert.equal(find(badCallback, 'Callback URL').status, 'fail');
});

test('doctor: the Fly runner, from the environment, per account, partial or absent', async () => {
  const flyEnv = { ...GOOD_ENV, RUNNER_BACKEND: 'fly-machines', RUNNER_CALLBACK_URL: '' };
  const full = await doctor({
    env: { ...flyEnv, FLY_API_TOKEN: 'fo1_x', FLY_SANDBOX_APP: 'sandbox', SANDBOX_IMAGE_DIGEST: 'img@sha256:1' },
  });
  assert.equal(find(full, 'Fly runner').status, 'pass');
  assert.equal(find(full, 'Callback URL').status, 'pass');

  const partial = await doctor({ env: { ...flyEnv, FLY_API_TOKEN: 'fo1_x' } });
  assert.equal(find(partial, 'Fly runner').status, 'fail');
  assert.match(find(partial, 'Fly runner').detail, /FLY_SANDBOX_APP, SANDBOX_IMAGE_DIGEST/);

  const perAccount = await doctor({ env: flyEnv, tables: { fly: 2 } });
  assert.equal(find(perAccount, 'Fly runner').status, 'pass');

  const none = await doctor({ env: flyEnv });
  assert.equal(find(none, 'Fly runner').status, 'warn');

  const unknown = await doctor({ env: { ...GOOD_ENV, RUNNER_BACKEND: 'ssh' } });
  assert.equal(find(unknown, 'RUNNER_BACKEND').status, 'fail');
});

test('doctor: stored credentials that no longer decrypt mean SECRET_KEY changed', async () => {
  const checks = await doctor({
    tables: {
      credentials: [
        { lane: 'claude', c: encryptSecret('sk-ant-oat01-x', 'an-older-secret-key-that-was-replaced') },
        { lane: 'codex', c: encryptSecret('sk-proj-x', SECRET_KEY) },
      ],
    },
  });
  assert.equal(find(checks, 'Encryption key').status, 'fail');
  assert.match(find(checks, 'Encryption key').detail, /1 of 2/);
  assert.equal(find(checks, 'Connected in the console').status, 'pass');

  const nothing = await doctor();
  assert.equal(find(nothing, 'Any model').status, 'warn');
});

test("doctor: environment problems come from the server's own settings definitions", async () => {
  const checks = await doctor({
    env: { ...GOOD_ENV, RUNNER_BACKEND: 'ssh', DOCKER_RUNNER_CPUS: 'lots', ALLOWED_OWNERS: 'acme,not a login' },
  });
  assert.match(find(checks, 'RUNNER_BACKEND').detail, /must be one of fly-machines, docker/);
  assert.equal(find(checks, 'DOCKER_RUNNER_CPUS').status, 'fail');
  assert.match(find(checks, 'ALLOWED_OWNERS').detail, /not GitHub logins: not a login/);
  // The rest still runs, on the settings that did check out.
  assert.equal(find(checks, 'Connection').status, 'pass');

  const dev = await doctor({ env: { NODE_ENV: 'development' } });
  assert.equal(find(dev, 'NODE_ENV').status, 'warn');
  assert.equal(find(dev, 'SECRET_KEY').status, 'warn');
});

test('doctor: served accounts follow ALLOWED_OWNERS, or the App owner', async () => {
  const extra = fakeGitHub({
    installations: async () => [
      { id: 1, account: { login: 'acme', type: 'Organization' }, repository_selection: 'all' },
      { id: 2, account: { login: 'stranger', type: 'User' }, repository_selection: 'selected' },
    ],
  });
  const unset = await doctor({ github: extra });
  assert.equal(find(unset, 'Served accounts').status, 'warn');
  assert.match(find(unset, 'Served accounts').detail, /@stranger/);
  assert.match(find(unset, 'ALLOWED_OWNERS').detail, /owns the GitHub App/);

  const listed = await doctor({ env: { ...GOOD_ENV, ALLOWED_OWNERS: 'acme, Stranger' }, github: extra });
  assert.equal(
    listed.find((c) => c.name === 'Served accounts'),
    undefined,
  );
  assert.equal(find(listed, 'ALLOWED_OWNERS').detail, '@acme, @stranger');
});

test('doctor: Members read is required once a served organisation installs the App', async () => {
  const { members: _, ...noMembers } = APP_PERMISSIONS;
  const app = async () => ({
    id: 4242,
    slug: 'acme-quellbot',
    name: 'x',
    owner: { login: 'acme' },
    permissions: noMembers,
    events: [...APP_EVENTS],
  });
  const org = await doctor({ github: fakeGitHub({ app }) });
  assert.equal(find(org, 'Permissions').status, 'fail');
  assert.match(find(org, 'Permissions').detail, /members: read, so no member of @acme can sign in/);

  const personal = await doctor({
    github: fakeGitHub({
      app,
      installations: async () => [{ id: 1, account: { login: 'acme', type: 'User' }, repository_selection: 'all' }],
    }),
  });
  assert.equal(find(personal, 'Permissions').status, 'warn');
});

test('renderReport: groups by section, shows fixes for problems, and sums up', () => {
  const text = renderReport(
    [
      { section: 'Environment', name: 'PUBLIC_URL', status: 'pass', detail: 'https://x' },
      { section: 'Environment', name: 'SECRET_KEY', status: 'fail', detail: 'not set', fix: 'set it' },
      { section: 'Runner', name: 'Docker', status: 'warn', detail: 'slow', fix: 'pull' },
    ],
    { color: false, version: 'v1.0.0', publicUrl: 'https://x' },
  );
  assert.match(text, /^quellbot doctor {2}v1\.0\.0 {2}https:\/\/x/);
  assert.match(text, /\nEnvironment\n {2}PASS {2}PUBLIC_URL/);
  assert.match(text, /FAIL {2}SECRET_KEY +not set\n +-> set it/);
  assert.match(text, /1 passed, 1 to look at, 1 failed\n$/);
  assert.ok(!text.includes('\u001b['), 'no colour codes when colour is off');
});
