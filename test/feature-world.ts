/**
 * A feature world: the deps every feature module takes, filled with the
 * in-memory stores, a fake GitHub and scripted runners, so a test drives a
 * whole feature from a webhook payload and asserts what it posted and recorded.
 */
import { MemoryActivityStore, MemoryAlertStore, MemoryGatewayTokenStore, MemoryRunStore } from '../src/adapters/memory/store.ts';
import { deploymentDefaults } from '../src/config/resolve.ts';
import { createBudgetGate } from '../src/features/shared/budget.ts';
import type { FeatureDeps } from '../src/features/shared/deps.ts';
import { createNotifier } from '../src/features/shared/notify.ts';
import type { LaneId } from '../src/lanes/index.ts';
import type {
  CredentialProvider,
  EngineResult,
  FixRunInput,
  InstallationClients,
  ResolvedRunner,
  RunnerBackend,
  RunnerResolution,
  Runners,
} from '../src/ports/index.ts';
import { TenantStore } from '../src/tenant/store.ts';
import { FakeRepoGitHub, FixedClock, StaticCredential } from './helpers.ts';

/** One model call a feature made on the runner. */
export interface PromptCall {
  lane: LaneId;
  model: string;
  system: string;
  user: string;
  clone?: { fullName: string; baseBranch: string; cloneToken: string } | undefined;
}

/**
 * Runners that never boot a machine: prompt runs answer from a script, and a
 * fix run is whatever backend the test hands in. `resolution` stands in for
 * the runner configuration (connected or not).
 */
export class ScriptedRunners implements Runners {
  prompts: PromptCall[] = [];
  /** Fix-run backends prepared, one per build that got past its checks. */
  fixRuns: FixRunInput[] = [];
  resolution: RunnerResolution;
  private readonly answer: (call: PromptCall) => EngineResult | null;
  private readonly fix: RunnerBackend | null;

  constructor(
    answer: (call: PromptCall) => EngineResult | null,
    fix: RunnerBackend | null = null,
    resolution: RunnerResolution = { ok: true, backend: 'fly-machines', fly: { apiToken: 't', app: 'sandbox', image: 'img' } },
  ) {
    this.answer = answer;
    this.fix = fix;
    this.resolution = resolution;
  }
  resolve(): RunnerResolution {
    return this.resolution;
  }
  offReason(): string | null {
    return this.resolution.ok ? null : 'no runner connected';
  }
  promptRun(_account: string, _repo: string, lane: LaneId, clone?: PromptCall['clone']) {
    if (!this.resolution.ok) return null;
    return async (_cred: unknown, model: string, system: string, user: string): Promise<EngineResult | null> => {
      const call = { lane, model, system, user, clone };
      this.prompts.push(call);
      return this.answer(call);
    };
  }
  fixRunner(_runner: ResolvedRunner, input: FixRunInput): RunnerBackend {
    // The backend is prepared before planning; only executing it is a run.
    this.fixRuns.push(input);
    return (
      this.fix ?? {
        execute: async () => {
          throw new Error('this test did not expect a fix run');
        },
        cancel: async () => {},
      }
    );
  }
}

/** Installation clients that always hand back the one fake repository. */
export function fakeInstallations(github: FakeRepoGitHub, configured = true): InstallationClients {
  return {
    configured,
    appJwt: () => 'app-jwt',
    installationToken: async () => 'installation-token',
    forRepo: async () => ({ github }),
    // Names the repository it is scoped to, so a test can see which one.
    cloneToken: async (_installationId, repo) => `clone-token:${repo}`,
  };
}

export interface WorldOptions {
  github?: FakeRepoGitHub;
  runners?: ScriptedRunners;
  credential?: CredentialProvider;
}

export function featureWorld(opts: WorldOptions = {}) {
  const clock = new FixedClock(new Date('2026-09-15T12:00:00Z'));
  const store = new MemoryRunStore(clock);
  const activity = new MemoryActivityStore(clock);
  const alerts = new MemoryAlertStore(clock);
  const gatewayTokens = new MemoryGatewayTokenStore();
  const tenant = new TenantStore('test-key', undefined, () => clock.now());
  const credential = opts.credential ?? new StaticCredential(true, 'claude_oauth_token');
  const github = opts.github ?? new FakeRepoGitHub();
  const runners = opts.runners ?? new ScriptedRunners(() => null);
  const defaults = deploymentDefaults({});
  const deps: FeatureDeps = {
    tenant,
    store,
    gatewayTokens,
    activity,
    credential,
    clock,
    defaults,
    repoNames: new Map(),
    budget: createBudgetGate({ tenant, credential, store, activity, clock, defaults }),
    notify: createNotifier({
      alerts,
      mailer: { configured: false, sendAlertEmail: async () => ({ ok: false }) },
      tenant,
      clock,
      publicUrl: 'https://quellbot.example.com',
    }),
    github: fakeInstallations(github),
    runners,
    config: {
      publicUrl: 'https://quellbot.example.com',
      runnerBackend: 'fly-machines',
      botHandle: 'quellbot',
      appSlug: 'quellbot',
      defaultModelTier: 'sonnet',
    },
  };
  return { deps, clock, store, activity, alerts, tenant, github, runners };
}

/**
 * A world on a metered API key whose account has already spent past its
 * monthly cap: the state in which every kind of model work must hold.
 */
export async function overCapWorld(opts: Omit<WorldOptions, 'credential'> = {}) {
  const w = featureWorld({ ...opts, credential: new StaticCredential(true, 'anthropic_api_key') });
  await w.tenant.setBudget('acme', { monthlyCapCents: 10 });
  await w.activity.record({ account: 'acme', repo: 'acme/app', kind: 'review', ref: '1', costCents: 50, model: 'm', note: 'earlier' });
  return w;
}

/** The repository every feature test's payloads name. */
export const REPO = { id: 100, name: 'app', owner: { login: 'acme' } };
export const INSTALLATION = { id: 1 };

/** Let fire-and-forget writes (activity rows) land before asserting. */
export const settle = (): Promise<void> => new Promise((r) => setImmediate(r));
