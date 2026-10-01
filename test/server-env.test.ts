/**
 * The server's settings come from one read of the environment, with the
 * defaults a fresh development checkout boots on.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bootProblems, hasDeploymentRunner, readServerConfig } from '../src/config/server-env.ts';

test('server env: an empty environment boots with development defaults', () => {
  const c = readServerConfig({});
  assert.equal(c.port, 8788);
  assert.equal(c.publicUrl, 'http://localhost:8788');
  assert.equal(c.webhookSecret, 'dev-webhook-secret');
  assert.equal(c.secretKey, 'dev-webhook-secret');
  assert.equal(c.runnerBackend, 'fly-machines');
  assert.equal(c.appVersion, 'dev');
  assert.equal(c.botHandle, 'quellbot');
  assert.equal(c.privateKey, '');
  assert.equal(c.installUrl, 'https://github.com/apps/quellbot/installations/new');
  assert.equal(c.flyRate, undefined);
  assert.deepEqual(c.log, { level: 'info', format: 'text' });
  assert.equal(hasDeploymentRunner(c), false);
});

test('server env: an inline private key wins over a key file and keeps its newlines', () => {
  const c = readServerConfig({ GITHUB_APP_PRIVATE_KEY: 'a\\nb', GITHUB_APP_PRIVATE_KEY_PATH: '/nope.pem' }, () => 'from-file');
  assert.equal(c.privateKey, 'a\nb');
  assert.equal(readServerConfig({ GITHUB_APP_PRIVATE_KEY_PATH: '/k.pem' }, () => 'from-file').privateKey, 'from-file');
});

test('server env: the bot handle follows the App slug unless set, and is lowercased', () => {
  assert.equal(readServerConfig({ GITHUB_APP_SLUG: 'MyBot' }).botHandle, 'mybot');
  assert.equal(readServerConfig({ GITHUB_APP_SLUG: 'x', BOT_HANDLE: 'Helper' }).botHandle, 'helper');
});

test('server env: the Fly rate accepts 0 and ignores garbage', () => {
  assert.equal(readServerConfig({ FLY_MACHINE_USD_PER_SEC: '0' }).flyRate, 0);
  assert.equal(readServerConfig({ FLY_MACHINE_USD_PER_SEC: 'abc' }).flyRate, undefined);
});

test('server env: a deployment runner needs all three Fly settings', () => {
  assert.equal(hasDeploymentRunner(readServerConfig({ FLY_API_TOKEN: 't', FLY_SANDBOX_APP: 'a' })), false);
  assert.equal(hasDeploymentRunner(readServerConfig({ FLY_API_TOKEN: 't', FLY_SANDBOX_APP: 'a', SANDBOX_IMAGE_DIGEST: 'i' })), true);
});

test('server env: the Docker runner is the deployment runner, with safe defaults and overrides', () => {
  const c = readServerConfig({ RUNNER_BACKEND: 'docker' });
  assert.equal(hasDeploymentRunner(c), true);
  assert.equal(c.runnerCallbackUrl, undefined);
  assert.deepEqual(c.docker, {
    host: undefined,
    image: 'ghcr.io/abdulmunimjemal/quellbot-sandbox:latest',
    network: 'quellbot-runners',
    cpus: 1,
    memoryMb: 1024,
    pidsLimit: 512,
    user: undefined,
    streamLogs: false,
  });
  const o = readServerConfig({
    RUNNER_BACKEND: 'docker',
    RUNNER_CALLBACK_URL: 'http://quellbot:8788',
    DOCKER_HOST: 'unix:///run/docker.sock',
    SANDBOX_IMAGE: 'registry.example/sandbox:1',
    DOCKER_RUNNER_NETWORK: 'runs',
    DOCKER_RUNNER_CPUS: '2.5',
    DOCKER_RUNNER_MEMORY_MB: '4096',
    DOCKER_RUNNER_PIDS: 'lots',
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
    pidsLimit: 512,
    user: '1001',
    streamLogs: true,
  });
});

test('server env: production refuses to boot on defaulted secrets and warns on a shared one', () => {
  const missing = { FLY_APP_NAME: 'q' };
  assert.equal(bootProblems(missing, readServerConfig(missing)).fatal.length, 1);
  const shared = { FLY_APP_NAME: 'q', SECRET_KEY: 's', GITHUB_WEBHOOK_SECRET: 's' };
  const p = bootProblems(shared, readServerConfig(shared));
  assert.deepEqual(p.fatal, []);
  assert.equal(p.warnings.length, 1);
  const dev = {};
  assert.deepEqual(bootProblems(dev, readServerConfig(dev)), { fatal: [], warnings: [] });
});
