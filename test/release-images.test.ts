/**
 * A release ships a server and a sandbox that match.
 *
 * The server and the sandbox speak one protocol, so a self-hoster must be
 * able to run the two from the same release. These read the workflows that
 * publish and deploy them and hold what that rests on: the Release workflow
 * publishes both images under the release tag, a server of that release
 * defaults to that sandbox tag, the deploy points the runners at the sandbox
 * of the tag it deploys before it deploys, and every third-party action stays
 * pinned to a commit.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { DEFAULT_DOCKER_SANDBOX_IMAGE } from '../src/config/server-env.ts';

interface Step {
  name?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
}
interface Job {
  needs?: string | string[];
  if?: string;
  uses?: string;
  with?: Record<string, unknown>;
  strategy?: { matrix?: { include?: Record<string, string>[] } };
  steps?: Step[];
}
interface Workflow {
  on: Record<string, unknown>;
  jobs: Record<string, Job>;
}

const workflow = (name: string): Workflow =>
  parse(readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8')) as Workflow;
/** A GitHub Actions expression, as the workflow file spells it. */
const expr = (inner: string): string => `\${{ ${inner} }}`;
const needs = (job: Job): string[] => (Array.isArray(job.needs) ? job.needs : job.needs ? [job.needs] : []);
const PACKAGE_VERSION = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;

test('sandbox image: built for Intel and ARM machines, and started on both before merge', () => {
  const { jobs } = workflow('sandbox-image');

  const build = jobs['build']!.steps!.find((s) => s.uses?.startsWith('docker/build-push-action@'));
  assert.equal(build?.with?.['platforms'], 'linux/amd64,linux/arm64', 'one tag works on an Apple Silicon Mac too');
  // Each on its own kind of machine: an emulated build does not prove the tools start.
  assert.deepEqual(jobs['smoke']!.strategy?.matrix?.include, [
    { platform: 'linux/amd64', runner: 'ubuntu-latest' },
    { platform: 'linux/arm64', runner: 'ubuntu-24.04-arm' },
  ]);
  const smoke = (jobs['smoke']!.steps ?? []).map((s) => s.run ?? '').join('\n');
  assert.match(smoke, /claude --version/);
  assert.match(smoke, /codex --version/);
});

test('release: both images are published from the tag, under the release tag', () => {
  const { jobs } = workflow('release');

  const sandbox = Object.values(jobs).find((j) => j.uses === './.github/workflows/sandbox-image.yml');
  assert.ok(sandbox, 'the release builds the sandbox image');
  assert.deepEqual(needs(sandbox), ['tag'], 'after the tag exists');
  assert.equal(sandbox.with?.['tag'], `v${expr('needs.tag.outputs.ver')}`, 'and names it by the release tag');

  const server = Object.values(jobs).find((j) =>
    j.steps?.some((s) => s.uses?.startsWith('docker/build-push-action@') && s.with?.['file'] === './Dockerfile'),
  );
  assert.ok(server, 'the release builds the server image');
  const steps = server.steps ?? [];
  assert.equal(
    steps.find((s) => s.uses?.startsWith('actions/checkout@'))?.with?.['ref'],
    expr('needs.tag.outputs.sha'),
    'from the tagged commit',
  );
  const push = steps.find((s) => s.uses?.startsWith('docker/build-push-action@'))!;
  assert.equal(push.with?.['push'], true);
  assert.match(String(push.with?.['build-args']), /APP_VERSION=v\$\{\{ needs\.tag\.outputs\.ver \}\}/, 'stamped with its version');
  assert.match(
    steps.map((s) => s.run ?? '').join('\n'),
    /ghcr\.io\/\$\{OWNER,,\}\/quellbot"[\s\S]*\$image:v\$VER/,
    'tagged :v<version> on GHCR',
  );

  // The deploy request waits for both, so nothing can approve a release whose images are missing.
  const request = Object.values(jobs).find((j) => j.steps?.some((s) => s.run?.includes('gh issue create')));
  assert.ok(request);
  const sandboxJob = Object.keys(jobs).find((k) => jobs[k] === sandbox)!;
  const serverJob = Object.keys(jobs).find((k) => jobs[k] === server)!;
  assert.ok(needs(request).includes(sandboxJob) && needs(request).includes(serverJob));
});

test('sandbox image: a release tag builds that tag and publishes it as :<tag>', () => {
  const wf = workflow('sandbox-image');
  assert.ok('workflow_call' in wf.on, 'the Release workflow can call it');
  assert.ok((wf.on['workflow_dispatch'] as { inputs?: Record<string, unknown> }).inputs?.['tag'], 'and a maintainer can rebuild a release');
  const steps = wf.jobs['build']!.steps ?? [];
  const choose = steps.find((s) => s.run?.includes('quellbot-sandbox'))!.run!;
  assert.match(choose, /ref=refs\/tags\/\$TAG/, 'a tag build checks out the tag');
  assert.match(choose, /tags=\$image:\$TAG/, 'and is tagged with it');
  assert.equal(steps.find((s) => s.uses?.startsWith('actions/checkout@'))?.with?.['ref'], expr('steps.tags.outputs.ref'));
  assert.equal(steps.find((s) => s.uses?.startsWith('docker/build-push-action@'))?.with?.['tags'], expr('steps.tags.outputs.tags'));
});

test('server default: the Docker runner starts from the sandbox of its own release', () => {
  assert.equal(DEFAULT_DOCKER_SANDBOX_IMAGE, `ghcr.io/abdulmunimjemal/quellbot-sandbox:v${PACKAGE_VERSION}`);
});

test('deploy: the runners are pointed at the sandbox of the deployed tag before the deploy', () => {
  const steps = workflow('deploy').jobs['deploy']!.steps ?? [];
  const point = steps.findIndex((s) => s.run?.includes('imagetools inspect'));
  const deploy = steps.findIndex((s) => s.run?.includes('flyctl deploy'));
  assert.ok(point >= 0 && point < deploy, 'the sandbox image is resolved first');
  const run = steps[point]!.run!;
  assert.match(run, /"\$repo:\$TAG"/, 'for the tag being deployed');
  assert.match(run, /quellbot-sandbox/);
  assert.match(run, /SANDBOX_IMAGE_DIGEST/);
  assert.match(run, /--stage/, 'staged, so it lands with the deploy');
});

test('deploy: exactly one server machine, checked before anything changes', () => {
  const steps = workflow('deploy').jobs['deploy']!.steps ?? [];
  const check = steps.findIndex((s) => s.run?.includes('flyctl machines list'));
  const firstChange = steps.findIndex((s) => /flyctl (secrets set|deploy)/.test(s.run ?? ''));
  assert.ok(check >= 0 && check < firstChange, 'an app with two machines stops the job first');
  assert.match(steps[check]!.run!, /-gt 1/);
  const deploy = steps.find((s) => s.run?.includes('flyctl deploy'))!.run!;
  assert.match(deploy, /--ha=false/, 'a first deploy must not create a second machine');
});

test('deploy: the default model is optional, checked, and lands with the deploy', () => {
  const steps = workflow('deploy').jobs['deploy']!.steps ?? [];
  const tier = steps.findIndex((s) => s.run?.includes('DEFAULT_MODEL_TIER='));
  assert.ok(tier >= 0 && tier < steps.findIndex((s) => s.run?.includes('flyctl deploy')));
  assert.equal((steps[tier] as { if?: string }).if, "vars.DEPLOY_MODEL_TIER != ''", 'left alone when the variable is not set');
  assert.match(steps[tier]!.run!, /opus \| sonnet\) ;;/);
  assert.match(steps[tier]!.run!, /--stage/);
});

test('workflows: every third-party action is pinned to a commit', () => {
  for (const name of ['release', 'sandbox-image', 'deploy']) {
    const { jobs } = workflow(name);
    for (const [id, job] of Object.entries(jobs)) {
      const uses = [job.uses, ...(job.steps ?? []).map((s) => s.uses)].filter((u): u is string => !!u && !u.startsWith('./'));
      for (const u of uses) assert.match(u, /@[0-9a-f]{40}$/, `${name}.yml ${id}: ${u}`);
    }
  }
});

test('compose: the server image is built with the version passed in, or dev', () => {
  const compose = parse(readFileSync(new URL('../docker-compose.yml', import.meta.url), 'utf8')) as {
    services: Record<string, { build?: { context?: string; args?: Record<string, string> } }>;
  };
  assert.equal(compose.services['quellbot']!.build?.args?.['APP_VERSION'], `\${APP_VERSION:-dev}`);
  const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
  assert.match(dockerfile, /^ARG APP_VERSION=dev$/m, 'the Dockerfile takes that argument');
  assert.match(dockerfile, /^ENV APP_VERSION=\$APP_VERSION$/m, 'and carries it into the running server');
});

test('compose: the command in its header reads the version from package.json', () => {
  // It uses sed, so a machine with only Docker can run it. sed prints nothing
  // when the line looks different, so hold the two together here. The script is
  // a constant: the test must not run whatever the file says.
  const script = 's/^  "version": "\\(.*\\)",$/\\1/p';
  const header = readFileSync(new URL('../docker-compose.yml', import.meta.url), 'utf8');
  assert.ok(header.includes(`VERSION="v$(sed -n '${script}' package.json)"`), 'the header has the command');
  const out = execFileSync('sed', ['-n', script, 'package.json'], { cwd: new URL('..', import.meta.url), encoding: 'utf8' });
  assert.equal(out.trim(), PACKAGE_VERSION);
});
