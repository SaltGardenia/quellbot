/**
 * The Docker sandbox backend against a fake Docker Engine API on a unix
 * socket: the container it creates (the security posture), where secrets go,
 * pulling, the network, the wall-clock limit, reaping, redacted logs, and a
 * build run end to end through runner selection.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DockerSandbox, EGRESS_SETUP_CAPS, pullQuery } from '../src/adapters/runner/docker.ts';
import type { EgressSettings } from '../src/adapters/runner/egress.ts';
import { DockerEngine, dockerEndpoint } from '../src/adapters/runner/docker-engine.ts';
import { SandboxRunner } from '../src/adapters/runner/sandbox-runner.ts';
import { RunnerTaskRegistry } from '../src/adapters/runner/task-registry.ts';
import { DEFAULT_CONFIG } from '../src/config/schema.ts';
import { readDockerSettings, type DockerRunnerSettings } from '../src/config/server-env.ts';
import { callbackBaseFor, createRunners } from '../src/adapters/runner/select.ts';
import type { FixTask, RunTask } from '../src/ports/index.ts';
import { CodexWritebackSlots } from '../src/server/codex-writeback.ts';
import { TenantStore } from '../src/tenant/store.ts';
import { FakeDockerEngine, type ContainerScript } from './fake-docker-engine.ts';
import { answering, callbackServer, handingBack, uploaded } from './runner-harness.ts';

const IMAGE = 'ghcr.io/example/quellbot-sandbox:test';
const OAUTH = 'sk-ant-oat01-ABCDEFGHIJKLMNOP_secret';
const CLONE = 'ghs_ABCDEFGHIJKLMNOPQRSTUVWX';

async function engine(script?: ContainerScript): Promise<FakeDockerEngine> {
  const e = await new FakeDockerEngine(script).listen();
  e.images.set(IMAGE, { User: 'runner' });
  return e;
}

function sandbox(e: FakeDockerEngine, logs: string[] = [], over: { user?: string; streamLogs?: boolean } = {}): DockerSandbox {
  return new DockerSandbox({
    engine: new DockerEngine({ socketPath: e.socketPath }),
    network: 'quellbot-runners',
    pidsLimit: 256,
    log: (m) => logs.push(m),
    ...over,
  });
}

function runner(
  e: FakeDockerEngine,
  logs: string[] = [],
  callbackBase: string | null = 'http://quellbot:8788',
  over: { user?: string; streamLogs?: boolean; egress?: EgressSettings } = {},
) {
  const { egress, ...backend } = over;
  return new SandboxRunner({
    backend: sandbox(e, logs, backend),
    image: IMAGE,
    tasks: new RunnerTaskRegistry(),
    codexWriteback: new CodexWritebackSlots(),
    callbackBase,
    egress,
    resources: { cpus: 2, memoryMb: 2048 },
    pollIntervalMs: 10,
    log: (m) => logs.push(m),
  });
}

function runTask(over: Partial<RunTask> = {}): RunTask {
  return {
    runId: 'r1',
    repoFullName: 'acme/app',
    baseBranch: 'main',
    baseSha: 'base-sha',
    issue: { number: 7, title: 'fix: crash', body: 'Steps' },
    guidance: null,
    plan: null,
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
    cred: { kind: 'claude_oauth_token', secret: OAUTH },
    run: runTask(),
    prompt: 'the build prompt',
    cloneToken: CLONE,
    deadline: new Date(Date.now() + 5_000),
    ...over,
  };
}

test('docker: DOCKER_HOST is a unix socket or a tcp address, the default socket when unset', () => {
  assert.deepEqual(dockerEndpoint(undefined), { socketPath: '/var/run/docker.sock' });
  assert.deepEqual(dockerEndpoint('unix:///run/user/1000/docker.sock'), { socketPath: '/run/user/1000/docker.sock' });
  assert.deepEqual(dockerEndpoint('tcp://10.0.0.2:2375'), { host: '10.0.0.2', port: 2375 });
  assert.throws(() => dockerEndpoint('ssh://me@host'), /DOCKER_HOST/);
});

test('docker: a pull names the tag, or the digest as is, and latest when there is neither', () => {
  assert.equal(pullQuery('ghcr.io/o/img:1.2'), 'fromImage=ghcr.io%2Fo%2Fimg&tag=1.2');
  assert.equal(pullQuery('localhost:5000/img'), 'fromImage=localhost%3A5000%2Fimg&tag=latest');
  assert.equal(pullQuery('ghcr.io/o/img@sha256:abc'), 'fromImage=ghcr.io%2Fo%2Fimg%40sha256%3Aabc');
});

test('docker: a fix container is locked down, sized, on its own network, and removed afterwards', async () => {
  const e = await engine();
  try {
    assert.deepEqual(await runner(e).startFix(fix()), { exited: true, upload: null });
    const create = e.requests.find((r) => r.method === 'POST' && r.path.startsWith('/containers/create'))!;
    const cfg = JSON.parse(create.body) as {
      Image: string;
      User?: string;
      Labels: Record<string, string>;
      HostConfig: Record<string, unknown>;
    };
    assert.equal(cfg.Image, IMAGE);
    assert.equal(cfg.User, '0:0', 'root only for the init script, which drops to the run user before the agent starts');
    assert.equal(cfg.Labels['dev.quellbot.runner'], 'true');
    const h = cfg.HostConfig;
    assert.equal(h['AutoRemove'], true);
    assert.equal(h['Privileged'], false);
    assert.deepEqual(h['CapDrop'], ['ALL']);
    assert.deepEqual(h['CapAdd'], ['NET_ADMIN', 'SETGID', 'SETPCAP', 'SETUID'], 'only what the firewall and the drop need');
    assert.deepEqual(h['SecurityOpt'], ['no-new-privileges:true']);
    assert.deepEqual(h['Binds'], []);
    assert.deepEqual(h['Mounts'], []);
    assert.equal(h['NetworkMode'], 'quellbot-runners');
    assert.equal(h['Memory'], 2048 * 1024 * 1024);
    assert.equal(h['MemorySwap'], h['Memory'], 'no swap on top of the memory limit');
    assert.equal(h['NanoCpus'], 2e9);
    assert.equal(h['PidsLimit'], 256);
    assert.ok(e.networks.has('quellbot-runners'), 'the network is created when missing');
    assert.equal(e.containers.size, 0, 'nothing is left behind');
  } finally {
    e.close();
  }
});

test('docker: secrets go only into the Env of the create call', async () => {
  const e = await engine();
  try {
    await runner(e).startFix(fix());
    const create = e.requests.find((r) => r.path.startsWith('/containers/create'))!;
    const env = (JSON.parse(create.body) as { Env: string[] }).Env;
    assert.ok(env.includes(`CLAUDE_CODE_OAUTH_TOKEN=${OAUTH}`));
    assert.ok(env.includes(`CLONE_TOKEN=${CLONE}`));
    const elsewhere = e.requests
      .filter((r) => r !== create)
      .map((r) => `${r.path} ${r.body}`)
      .join('\n');
    assert.ok(!elsewhere.includes(OAUTH) && !elsewhere.includes(CLONE), 'no other request carries a secret');
    assert.ok(!create.path.includes(OAUTH) && !create.path.includes(CLONE), 'not in the container name or query');
    assert.ok(!JSON.stringify((JSON.parse(create.body) as { Labels: unknown }).Labels).includes(OAUTH));
  } finally {
    e.close();
  }
});

function lastCreate(e: FakeDockerEngine): { User?: string; Env: string[]; HostConfig: Record<string, unknown> } {
  return JSON.parse(e.requests.filter((x) => x.path.startsWith('/containers/create')).at(-1)!.body);
}

test('docker: with egress open the container starts as the run user with no capability at all', async () => {
  const e = await engine();
  try {
    const open = { egress: { mode: 'open' as const, registries: [] } };
    e.images.set(IMAGE, { User: '' }); // the sandbox image itself starts as root, for the lockdown
    await runner(e, [], 'http://quellbot:8788', open).startFix(fix());
    const cfg = lastCreate(e);
    assert.equal(cfg.User, 'runner', 'never root: there is nothing to set up');
    assert.equal(cfg.HostConfig['CapAdd'], undefined);
    assert.deepEqual(cfg.HostConfig['CapDrop'], ['ALL']);
    assert.ok(cfg.Env.includes('EGRESS=open'));

    e.images.set(IMAGE, { User: 'builder' });
    await runner(e, [], 'http://quellbot:8788', open).startFix(fix());
    assert.equal(lastCreate(e).User, undefined, "an image's own non-root user is kept");

    await runner(e, [], 'http://quellbot:8788', { ...open, user: '1001:1001' }).startFix(fix());
    assert.equal(lastCreate(e).User, '1001:1001', 'DOCKER_RUNNER_USER wins');
  } finally {
    e.close();
  }
});

test('docker: with egress locked DOCKER_RUNNER_USER is who the init script drops to, never who the container starts as', async () => {
  const e = await engine();
  try {
    await runner(e, [], 'http://quellbot:8788', { user: '1001:1001' }).startFix(fix());
    const cfg = lastCreate(e);
    assert.equal(cfg.User, '0:0');
    assert.ok(cfg.Env.includes('SANDBOX_USER=1001:1001'));
    assert.deepEqual(cfg.HostConfig['CapAdd'], [...EGRESS_SETUP_CAPS, 'CHOWN'], 'to hand /work to that user');
  } finally {
    e.close();
  }
});

test('docker: a missing image is pulled once; one that cannot be pulled fails the start', async () => {
  const e = await engine();
  e.images.clear();
  try {
    e.pullable.set(IMAGE, { User: 'runner' });
    assert.deepEqual(await runner(e).startFix(fix()), { exited: true, upload: null });
    assert.equal(e.requests.filter((r) => r.path.startsWith('/images/create')).length, 1);
    await runner(e).startFix(fix());
    assert.equal(e.requests.filter((r) => r.path.startsWith('/images/create')).length, 1, 'no second pull');

    e.images.clear();
    e.pullable.clear();
    await assert.rejects(runner(e).startFix(fix()), /could not pull/);
    assert.equal(
      await runner(e).startPrompt({
        accountLogin: 'acme',
        lane: 'claude',
        cred: { kind: 'claude_oauth_token', secret: OAUTH },
        model: 'm',
        systemPrompt: 's',
        userPrompt: 'u',
      }),
      null,
    );
  } finally {
    e.close();
  }
});

test('docker: a container still running at its deadline is killed and removed', async () => {
  const e = await engine(
    () =>
      new Promise(() => {
        /* hangs forever */
      }),
  );
  try {
    const logs: string[] = [];
    const exit = await runner(e, logs).startFix(fix({ deadline: new Date(Date.now() + 150) }));
    assert.equal(exit.exited, false);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(e.containers.size, 0);
    assert.ok(e.requests.some((r) => r.method === 'DELETE' && r.path.includes('force=true')));
  } finally {
    e.close();
  }
});

test('docker: the wall clock holds even when nobody waits on the container', async () => {
  const e = await engine(() => new Promise(() => {}));
  try {
    const logs: string[] = [];
    await sandbox(e, logs).start({
      image: IMAGE,
      env: {},
      resources: { cpus: 1, memoryMb: 512 },
      timeoutMs: 100,
      label: 'orphan',
      egress: 'locked',
    });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(e.containers.size, 0);
    assert.ok(logs.some((l) => l.includes('reached its deadline')));
  } finally {
    e.close();
  }
});

test('docker: a container left past its deadline by an earlier process is reaped on the next start', async () => {
  const e = await engine();
  try {
    const stale = e.seed({ 'dev.quellbot.runner': 'true', 'dev.quellbot.deadline': String(Date.now() - 60_000) });
    const live = e.seed({ 'dev.quellbot.runner': 'true', 'dev.quellbot.deadline': String(Date.now() + 60_000) });
    const other = e.seed({ 'com.example.app': 'web' });
    await runner(e).startFix(fix());
    assert.ok(!e.containers.has(stale));
    assert.ok(e.containers.has(live), 'a run still inside its deadline is left alone');
    assert.ok(e.containers.has(other), 'containers quellbot did not start are never touched');
  } finally {
    e.close();
  }
});

test('docker: a failed run logs its last output with every secret redacted', async () => {
  const e = await engine(async (env) => ({
    exitCode: 1,
    output: `cloning https://x-access-token:${env['CLONE_TOKEN']}@github.com/acme/app.git\nauth ${env['CLAUDE_CODE_OAUTH_TOKEN']}\nreason: push failed\n`,
  }));
  try {
    const logs: string[] = [];
    await runner(e, logs).startFix(fix());
    await new Promise((r) => setTimeout(r, 50));
    const out = logs.join('\n');
    assert.ok(out.includes('reason: push failed'), 'the tail is there to debug with');
    assert.ok(out.includes('exited with 1'));
    assert.ok(!out.includes(CLONE) && !out.includes(OAUTH), out);
    assert.ok(out.includes('[REDACTED]'));
  } finally {
    e.close();
  }
});

test('docker: a clean run prints nothing of its output; DOCKER_RUNNER_LOGS=all streams it, redacted', async () => {
  const e = await engine(async (env) => ({
    exitCode: 0,
    output: `working with ${env['CLAUDE_CODE_OAUTH_TOKEN']}\nQUELLBOT_RESULT=fixed\n`,
  }));
  try {
    const quiet: string[] = [];
    await runner(e, quiet).startFix(fix());
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(!quiet.some((l) => l.includes('QUELLBOT_RESULT')));

    const loud: string[] = [];
    await runner(e, loud, 'http://quellbot:8788', { streamLogs: true }).startFix(fix());
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(loud.some((l) => l.includes('QUELLBOT_RESULT=fixed')));
    assert.ok(!loud.join('\n').includes(OAUTH));
  } finally {
    e.close();
  }
});

// --- through runner selection -------------------------------------------------

function settings(e: FakeDockerEngine, over: Partial<DockerRunnerSettings> = {}): DockerRunnerSettings {
  return { ...readDockerSettings({}), host: `unix://${e.socketPath}`, image: IMAGE, ...over };
}

test('docker: RUNNER_BACKEND=docker runs every account on the host, whatever Fly is connected', async () => {
  const tenant = new TenantStore('k');
  await tenant.setAccountFly('acme', 'fly-token', 'fly-app', 'fly-img');
  const base = {
    tenant,
    deploymentFly: {},
    publicUrl: 'https://q.example',
    runnerTasks: new RunnerTaskRegistry(),
    codexWriteback: new CodexWritebackSlots(),
    log: () => {},
  };
  const docker = readDockerSettings({ DOCKER_HOST: 'unix:///var/run/docker.sock' });
  const r = createRunners({ ...base, runnerBackend: 'docker', docker });
  assert.deepEqual(r.resolve('acme', 'acme/app'), { ok: true, backend: 'docker', docker });
  assert.deepEqual(r.resolve('other', 'other/app'), { ok: true, backend: 'docker', docker });
  const broken = createRunners({ ...base, runnerBackend: 'docker', docker: readDockerSettings({ DOCKER_HOST: 'ssh://me@host' }) });
  assert.deepEqual(broken.resolve('acme', 'acme/app'), { ok: false, reason: 'not_connected' });
});

test('docker: a build runs end to end: plan over the callbacks, then a fix handed back and staged', async () => {
  const cb = await callbackServer();
  const spec = (env: Record<string, string>) => ({
    image: IMAGE,
    env,
    resources: { cpus: 1, memoryMb: 1 },
    timeoutMs: 1,
    label: '',
    egress: 'locked' as const,
  });
  const e = await engine(async (env) => {
    assert.equal(env['CLONE_TOKEN'], CLONE);
    if (env['MODE'] === 'plan') {
      await answering('1. Guard the empty input.')(spec(env));
      return { exitCode: 0 };
    }
    // What the entrypoint does once the agent is done: post the files back.
    await handingBack({ outcome: 'fixed', files: [uploaded('src/parse.ts', 'x\n')] })(spec(env));
    return { exitCode: 0, output: 'QUELLBOT_RESULT=fixed\n' };
  });
  try {
    const runners = createRunners({
      tenant: new TenantStore('k'),
      runnerBackend: 'docker',
      deploymentFly: {},
      docker: settings(e),
      publicUrl: 'https://q.example',
      runnerCallbackUrl: cb.base,
      runnerTasks: cb.runnerTasks,
      codexWriteback: cb.codexWriteback,
      log: () => {},
    });
    const plan = runners.promptRun('acme', 'acme/app', 'claude', { fullName: 'acme/app', baseBranch: 'main', cloneToken: CLONE })!;
    assert.equal(
      (await plan({ kind: 'claude_oauth_token', secret: OAUTH }, 'claude-sonnet-5', 'sys', 'plan it'))?.text,
      '1. Guard the empty input.',
    );

    const placement = runners.resolve('acme', 'acme/app');
    assert.ok(placement.ok);
    const staged: string[][] = [];
    const github = {
      stageCommit: async (input: { files: Array<{ path: string }> }) => {
        staged.push(input.files.map((f) => f.path));
        return {
          sha: 'f'.repeat(40),
          changes: [
            {
              path: 'src/parse.ts',
              additions: 1,
              deletions: 0,
              addedLines: ['x'],
              isBinary: false,
              newSize: 1,
              isSymlink: false,
              isSubmodule: false,
            },
          ],
        };
      },
    } as never;
    const backend = runners.fixRunner(placement, {
      accountLogin: 'acme',
      lane: 'claude',
      cred: { kind: 'claude_oauth_token', secret: OAUTH },
      cloneToken: CLONE,
      github,
    });
    const result = await backend.execute(runTask(), { deadline: new Date(Date.now() + 5_000) });
    assert.equal(result.outcome, 'fixed');
    assert.deepEqual(staged, [['src/parse.ts']]);
    assert.equal(result.bundlePath, `commit://${'f'.repeat(40)}`);
    assert.match(JSON.stringify(result.report), /a throwaway Docker container/);
    assert.equal(e.containers.size, 0);
  } finally {
    e.close();
    cb.close();
  }
});

test('docker: callbacks may use plain http only to an address on the same host', () => {
  assert.equal(callbackBaseFor('docker', 'http://quellbot:8788'), 'http://quellbot:8788');
  assert.equal(callbackBaseFor('docker', 'http://host.docker.internal:8788'), 'http://host.docker.internal:8788');
  assert.equal(callbackBaseFor('docker', 'http://172.18.0.1:8788'), 'http://172.18.0.1:8788');
  assert.equal(callbackBaseFor('docker', 'http://192.168.1.10:8788'), 'http://192.168.1.10:8788');
  assert.equal(callbackBaseFor('docker', 'http://quellbot.example.com'), null);
  assert.equal(callbackBaseFor('docker', 'http://8.8.8.8'), null);
  assert.equal(callbackBaseFor('docker', 'https://quellbot.example.com'), 'https://quellbot.example.com');
  assert.equal(callbackBaseFor('fly-machines', 'http://quellbot:8788'), null, 'a Fly Machine calls back over the internet');
});
