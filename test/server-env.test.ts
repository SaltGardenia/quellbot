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
