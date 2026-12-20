/**
 * The server's settings come from one read of the environment. A development
 * checkout boots on built-in values; anything else must set what a deployment
 * needs, and every missing or malformed setting is reported at once.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  ConfigInvalid,
  DEV_SECRET_KEY,
  DEV_WEBHOOK_SECRET,
  hasDeploymentRunner,
  loadServerConfig,
  readServerConfig,
} from '../src/config/server-env.ts';

const PACKAGE_VERSION = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;

type Env = Record<string, string | undefined>;

/** A development checkout with `over` set. */
const dev = (over: Env = {}) => readServerConfig({ NODE_ENV: 'development', ...over });

const PEM = '-----BEGIN RSA PRIVATE KEY-----\nMIIB\n-----END RSA PRIVATE KEY-----';

/** Everything a real deployment must set. */
const DEPLOYMENT: Env = {
  PUBLIC_URL: 'https://quellbot.example.com',
  GITHUB_APP_ID: '12345',
  GITHUB_APP_PRIVATE_KEY: PEM,
  GITHUB_WEBHOOK_SECRET: 'w'.repeat(40),
  SECRET_KEY: 'k'.repeat(40),
  DATABASE_URL: 'postgres://quellbot:pw@db:5432/quellbot',
  GITHUB_APP_CLIENT_ID: 'Iv1.abc',
  GITHUB_OAUTH_CLIENT_SECRET: 'oauth-secret',
};

function problems(env: Env): string[] {
  const r = loadServerConfig(env, () => PEM);
  assert.equal(r.ok, false, 'expected the settings to be refused');
  return r.ok ? [] : r.problems;
}

test('server env: a development checkout boots on built-in values, and says which secrets are stand-ins', () => {
  const r = loadServerConfig({ NODE_ENV: 'development' });
  assert.ok(r.ok);
  const c = r.config;
  assert.equal(c.development, true);
  assert.equal(c.port, 8788);
  assert.equal(c.publicUrl, 'http://localhost:8788');
  assert.equal(c.webhookSecret, DEV_WEBHOOK_SECRET);
  assert.equal(c.secretKey, DEV_SECRET_KEY);
  assert.notEqual(c.secretKey, c.webhookSecret, 'the two stand-ins are different keys');
  assert.equal(c.databaseUrl, undefined);
  assert.equal(c.runnerBackend, 'fly-machines');
  assert.equal(c.appVersion, 'dev');
  assert.equal(c.botHandle, 'quellbot');
  assert.equal(c.privateKey, '');
  assert.equal(c.installUrl, 'https://github.com/apps/quellbot/installations/new');
  assert.equal(c.flyRate, undefined);
  assert.equal(c.trustProxy, false);
  assert.deepEqual(c.log, { level: 'info', format: 'text' });
  assert.equal(hasDeploymentRunner(c), false);
  assert.ok(r.warnings.some((w) => /GITHUB_WEBHOOK_SECRET and SECRET_KEY use development values/.test(w)));
});

test('server env: outside development every missing required setting is listed at once', () => {
  // With part of an App configured, the rest of it is required too.
  for (const env of [
    { GITHUB_APP_ID: '1' },
    { NODE_ENV: 'production', GITHUB_WEBHOOK_SECRET: 'w' },
    { NODE_ENV: 'test', GITHUB_APP_ID: '1' },
  ]) {
    const p = problems(env).join('\n');
    for (const name of ['PUBLIC_URL', 'GITHUB_APP_ID', 'GITHUB_APP_PRIVATE_KEY', 'GITHUB_WEBHOOK_SECRET', 'DATABASE_URL', 'SECRET_KEY']) {
      if (env[name as keyof typeof env]) continue;
      assert.match(p, new RegExp(`^${name} is not set`, 'm'), `${name} is reported for ${JSON.stringify(env)}`);
    }
  }
});

test('server env: with no GitHub App at all, a deployment starts in setup mode and still requires the rest', () => {
  const p = problems({}).join('\n');
  for (const name of ['PUBLIC_URL', 'DATABASE_URL', 'SECRET_KEY']) assert.match(p, new RegExp(`^${name} is not set`, 'm'));
  for (const name of ['GITHUB_APP_ID', 'GITHUB_APP_PRIVATE_KEY', 'GITHUB_WEBHOOK_SECRET'])
    assert.doesNotMatch(p, new RegExp(`^${name}`, 'm'));

  const { GITHUB_APP_ID: _id, GITHUB_APP_PRIVATE_KEY: _key, GITHUB_WEBHOOK_SECRET: _secret, ...noApp } = DEPLOYMENT;
  const r = loadServerConfig(noApp, () => PEM);
  assert.ok(r.ok);
  assert.equal(r.config.setupMode, true);
  assert.equal(r.config.appId, undefined);
  // Nobody can forge a delivery: the secret is random, never the development constant.
  assert.notEqual(r.config.webhookSecret, DEV_WEBHOOK_SECRET);
  assert.ok(r.config.webhookSecret.length >= 32);
  assert.notEqual(readServerConfig(noApp, () => PEM).webhookSecret, r.config.webhookSecret, 'a fresh random secret on every boot');
  assert.ok(r.warnings.some((w) => w.includes('https://quellbot.example.com/setup/github-app')));
  assert.equal(readServerConfig(DEPLOYMENT, () => PEM).setupMode, false);
});

test('server env: no secret falls back to a constant or to another secret outside development', () => {
  const { SECRET_KEY: _key, ...noKey } = DEPLOYMENT;
  assert.deepEqual(problems(noKey), [
    'SECRET_KEY is not set. The key that encrypts every stored credential (AES-256-GCM) and signs console sessions.',
  ]);
  const { GITHUB_WEBHOOK_SECRET: _secret, ...noSecret } = DEPLOYMENT;
  assert.match(problems(noSecret).join('\n'), /^GITHUB_WEBHOOK_SECRET is not set/m);
  // A blank value is not a value.
  assert.match(problems({ ...DEPLOYMENT, SECRET_KEY: '   ' }).join('\n'), /^SECRET_KEY is not set/m);
});

test('server env: malformed values are all reported together, and secrets are never echoed', () => {
  const p = problems({
    ...DEPLOYMENT,
    PORT: 'eighty',
    LOG_LEVEL: 'loud',
    RUNNER_BACKEND: 'ssh',
    DEFAULT_EFFORT_CODEX: 'turbo',
    FLY_MACHINE_USD_PER_SEC: 'abc',
    DOCKER_RUNNER_PIDS: 'lots',
    TRUST_PROXY: 'yes',
    ALLOWED_OWNERS: 'acme, not a login',
    DATABASE_URL: 'mysql://root:hunter2@db/q', // ggignore: fake value, checks secrets are not echoed
    GITHUB_APP_PRIVATE_KEY: 'not-a-key-hunter3', // ggignore: fake value
  });
  assert.equal(p.length, 10, p.join('\n'));
  assert.ok(p.includes('PORT must be a whole number from 1 to 65535 (it is "eighty").'));
  assert.ok(p.includes('LOG_LEVEL must be one of debug, info, warn, error (it is "loud").'));
  assert.ok(p.includes('RUNNER_BACKEND must be one of fly-machines, docker (it is "ssh").'));
  assert.ok(p.some((l) => l.startsWith('ALLOWED_OWNERS holds names that are not GitHub logins: not a login')));
  assert.ok(p.includes('DATABASE_URL must be a postgres:// connection URL.'));
  assert.ok(!p.join('\n').includes('hunter'), 'a secret value never appears in a problem');
});

test('server env: a complete deployment loads, and warns about what is weak but not fatal', () => {
  const ok = loadServerConfig(DEPLOYMENT);
  assert.ok(ok.ok);
  assert.equal(ok.config.development, false);
  assert.deepEqual(ok.warnings, []);
  assert.equal(ok.config.privateKey, PEM);
  assert.equal(ok.config.publicUrl, 'https://quellbot.example.com');

  const weak = loadServerConfig({ ...DEPLOYMENT, SECRET_KEY: 'short', GITHUB_WEBHOOK_SECRET: 'short', GITHUB_OAUTH_CLIENT_SECRET: '' });
  assert.ok(weak.ok);
  assert.equal(weak.warnings.length, 3, weak.warnings.join('\n'));
  assert.ok(weak.warnings.some((w) => w.startsWith('SECRET_KEY equals GITHUB_WEBHOOK_SECRET')));
  assert.ok(weak.warnings.some((w) => w.startsWith('SECRET_KEY is shorter than 32')));
  assert.ok(weak.warnings.some((w) => w.startsWith('console sign-in is off')));
});

test('server env: readServerConfig throws one error naming every problem', () => {
  assert.throws(
    () => readServerConfig({ PORT: 'x' }),
    (e: unknown) => e instanceof ConfigInvalid && e.problems.length === 4 && /PORT must be/.test(e.message),
  );
});

test('server env: the App key comes inline (newlines escaped) or from a file, and an unreadable file is a problem', () => {
  const { GITHUB_APP_PRIVATE_KEY: _k, ...noKey } = DEPLOYMENT;
  const inline = readServerConfig({
    ...noKey,
    GITHUB_APP_PRIVATE_KEY: PEM.replace(/\n/g, '\\n'),
    GITHUB_APP_PRIVATE_KEY_PATH: '/nope.pem',
  });
  assert.equal(inline.privateKey, PEM, 'inline wins and keeps its newlines');
  assert.equal(readServerConfig({ ...noKey, GITHUB_APP_PRIVATE_KEY_PATH: '/k.pem' }, () => 'from-file').privateKey, 'from-file');
  const r = loadServerConfig({ ...noKey, GITHUB_APP_PRIVATE_KEY_PATH: '/missing.pem' }, () => {
    throw new Error('ENOENT');
  });
  assert.ok(!r.ok && r.problems.some((p) => p.startsWith('GITHUB_APP_PRIVATE_KEY_PATH names a file that cannot be read')));
});

test('server env: the bot handle follows the App slug unless set, and is lowercased', () => {
  assert.equal(dev({ GITHUB_APP_SLUG: 'MyBot' }).botHandle, 'mybot');
  assert.equal(dev({ GITHUB_APP_SLUG: 'x', BOT_HANDLE: 'Helper' }).botHandle, 'helper');
});

test('server env: the Fly rate accepts 0', () => {
  assert.equal(dev({ FLY_MACHINE_USD_PER_SEC: '0' }).flyRate, 0);
  assert.equal(dev({ FLY_MACHINE_USD_PER_SEC: '0.00001' }).flyRate, 0.00001);
});

test('server env: a deployment runner needs all three Fly settings', () => {
  assert.equal(hasDeploymentRunner(dev({ FLY_API_TOKEN: 't', FLY_SANDBOX_APP: 'a' })), false);
  assert.equal(hasDeploymentRunner(dev({ FLY_API_TOKEN: 't', FLY_SANDBOX_APP: 'a', SANDBOX_IMAGE_DIGEST: 'i' })), true);
});

test('server env: the model defaults and the proxy setting are read with everything else', () => {
  const c = dev({ DEFAULT_MODEL_TIER: 'opus', DEFAULT_MODEL_CODEX: 'gpt-x', DEFAULT_EFFORT_CODEX: 'high', TRUST_PROXY: 'true' });
  assert.deepEqual(c.models, { tier: 'opus', claude: '', codex: 'gpt-x', effort: 'high' });
  assert.equal(dev().defaultModelTier, 'opus', 'the built-in tier');
  assert.equal(dev({ DEFAULT_MODEL_TIER: 'sonnet' }).defaultModelTier, 'sonnet');
  assert.equal(dev({ DEFAULT_MODEL_TIER: 'Sonnet' }).defaultModelTier, 'sonnet', 'any case the settings check accepts');
  assert.equal(c.trustProxy, true);
});

test('server env: the Docker runner is the deployment runner, with safe defaults and overrides', () => {
  const c = dev({ RUNNER_BACKEND: 'docker' });
  assert.equal(hasDeploymentRunner(c), true);
  assert.equal(c.runnerCallbackUrl, undefined);
  assert.deepEqual(c.docker, {
    host: undefined,
    // The sandbox of this server's own release, never a moving :latest.
    image: `ghcr.io/abdulmunimjemal/quellbot-sandbox:v${PACKAGE_VERSION}`,
    network: 'quellbot-runners',
    cpus: 1,
    memoryMb: 1024,
    pidsLimit: 512,
    user: undefined,
    streamLogs: false,
  });
  const o = dev({
    RUNNER_BACKEND: 'docker',
    RUNNER_CALLBACK_URL: 'http://quellbot:8788',
    DOCKER_HOST: 'unix:///run/docker.sock',
    SANDBOX_IMAGE: 'registry.example/sandbox:1',
    DOCKER_RUNNER_NETWORK: 'runs',
    DOCKER_RUNNER_CPUS: '2.5',
    DOCKER_RUNNER_MEMORY_MB: '4096',
    DOCKER_RUNNER_PIDS: '256',
    DOCKER_RUNNER_USER: '1001',
    DOCKER_RUNNER_LOGS: 'all',
  });
  assert.equal(o.runnerCallbackUrl, 'http://quellbot:8788');
  assert.deepEqual(o.docker, {
    host: 'unix:///run/docker.sock',
    image: 'registry.example/sandbox:1',
    network: 'runs',
    cpus: 2.5,
    memoryMb: 4096,
    pidsLimit: 256,
    user: '1001',
    streamLogs: true,
  });
});
