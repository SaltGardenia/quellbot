/**
 * Runner selection: the repo's own runner, then the account's, then the
 * deployment's; nothing when none is complete or the backend is unknown, and
 * no prompt run over plain http.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRunners, type RunnerDeps } from '../src/adapters/runner/select.ts';
import { RunnerTaskRegistry } from '../src/adapters/runner/task-registry.ts';
import { readDockerSettings } from '../src/config/server-env.ts';
import { CodexWritebackSlots } from '../src/server/codex-writeback.ts';
import { TenantStore } from '../src/tenant/store.ts';

function deps(over: Partial<RunnerDeps> = {}): RunnerDeps & { tenant: TenantStore } {
  const tenant = new TenantStore('k');
  return {
    tenant,
    runnerBackend: 'fly-machines',
    deploymentFly: {},
    publicUrl: 'https://quellbot.example.com',
    runnerTasks: new RunnerTaskRegistry(),
    codexWriteback: new CodexWritebackSlots(),
    log: () => {},
    ...over,
  } as RunnerDeps & { tenant: TenantStore };
}

test('runner: the deployment runner serves an account that connected none', () => {
  const r = createRunners(deps({ deploymentFly: { apiToken: 'dep', app: 'dep-app', image: 'dep-img' } }));
  assert.deepEqual(r.resolve('acme', 'acme/app'), {
    ok: true,
    backend: 'fly-machines',
    fly: { apiToken: 'dep', app: 'dep-app', image: 'dep-img' },
  });
});

test('runner: an account connection wins over the deployment, and a repo override over both', async () => {
  const d = deps({ deploymentFly: { apiToken: 'dep', app: 'dep-app', image: 'dep-img' } });
  await d.tenant.setAccountFly('acme', 'acct-token', 'acct-app', 'acct-img');
  const r = createRunners(d);
  assert.deepEqual(r.resolve('acme', 'acme/app'), {
    ok: true,
    backend: 'fly-machines',
    fly: { apiToken: 'acct-token', app: 'acct-app', image: 'acct-img' },
  });
  assert.deepEqual(r.resolve('other', 'other/app'), {
    ok: true,
    backend: 'fly-machines',
    fly: { apiToken: 'dep', app: 'dep-app', image: 'dep-img' },
  });
});

test('runner: an incomplete runner, or an unknown backend, resolves to nothing', () => {
  assert.deepEqual(createRunners(deps({ deploymentFly: { apiToken: 't', app: 'a' } })).resolve('acme', 'acme/app'), {
    ok: false,
    reason: 'not_connected',
  });
  const unknown = createRunners(deps({ runnerBackend: 'local-docker', deploymentFly: { apiToken: 't', app: 'a', image: 'i' } }));
  assert.deepEqual(unknown.resolve('acme', 'acme/app'), { ok: false, reason: 'unknown_backend' });
  assert.equal(unknown.promptRun('acme', 'acme/app', 'claude'), null);
});

test('runner: a prompt run needs an https public URL, since the machine calls back over it', () => {
  const complete = { apiToken: 't', app: 'a', image: 'i' };
  assert.equal(
    createRunners(deps({ deploymentFly: complete, publicUrl: 'http://localhost:8788' })).promptRun('acme', 'acme/app', 'claude'),
    null,
  );
  assert.equal(typeof createRunners(deps({ deploymentFly: complete })).promptRun('acme', 'acme/app', 'claude'), 'function');
});

test('runner: when prompt runs are off, the reason names what to fix', () => {
  const complete = { apiToken: 't', app: 'a', image: 'i' };
  assert.equal(createRunners(deps({ deploymentFly: complete })).offReason('acme', 'acme/app'), null);
  assert.match(createRunners(deps()).offReason('acme', 'acme/app')!, /no Fly runner connected/);
  assert.match(
    createRunners(deps({ deploymentFly: complete, publicUrl: 'http://localhost:8788' })).offReason('acme', 'acme/app')!,
    /must be https/,
  );
  assert.match(createRunners(deps({ runnerBackend: 'kubernetes' })).offReason('acme', 'acme/app')!, /RUNNER_BACKEND=kubernetes/);

  const docker = { ...readDockerSettings({}) };
  const onHost = createRunners(deps({ runnerBackend: 'docker', docker, runnerCallbackUrl: 'http://quellbot:8080' }));
  assert.equal(onHost.offReason('acme', 'acme/app'), null);
  assert.equal(typeof onHost.promptRun('acme', 'acme/app', 'claude'), 'function');
  const publicHttp = createRunners(deps({ runnerBackend: 'docker', docker, publicUrl: 'http://quellbot.example.com' }));
  assert.equal(publicHttp.promptRun('acme', 'acme/app', 'claude'), null);
  assert.match(publicHttp.offReason('acme', 'acme/app')!, /RUNNER_CALLBACK_URL/);
  const badHost = createRunners(deps({ runnerBackend: 'docker', docker: { ...docker, host: 'ssh://me@host' } }));
  assert.match(badHost.offReason('acme', 'acme/app')!, /DOCKER_HOST/);
});
