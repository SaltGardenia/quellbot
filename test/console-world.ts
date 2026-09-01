/**
 * A console wired to the memory adapters, exactly as main.ts wires Postgres.
 *
 * Shared by every test that drives the real provider (`createDashboardData`)
 * rather than a stub, so what those tests assert is the behaviour the console
 * actually gets. Lives here rather than in one test file because two of them
 * now need the same account, the same seeded runs and the same rendered page.
 */
import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import { MemoryRunStore, MemoryActivityStore } from '../src/adapters/memory/store.ts';
import { createDashboardData, type ConsoleDataDeps } from '../src/server/console-data.ts';
import { handleDashboard, type DashboardData, type RunsQuery } from '../src/server/dashboard.ts';
import { TenantStore } from '../src/tenant/store.ts';
import { CURRENT_TERMS_VERSION } from '../src/shared/terms.ts';
import type { ActivityKind, RunStatus } from '../src/domain/types.ts';
import { FixedClock, StaticCredential } from './helpers.ts';
import { fakeReq, fakeRes, makeDeps, SECRET } from './dashboard-harness.ts';
import { MemoryAdminStore } from '../src/adapters/memory/admin-store.ts';
import { AdminData } from '../src/server/admin-data.ts';

export const DEFAULTS = { monthlyCapCents: 5000, maxModelCallsPerRun: 40 };
export const START = new Date('2026-08-10T09:00:00.000Z');

export interface World {
  store: MemoryRunStore;
  activity: MemoryActivityStore;
  tenant: TenantStore;
  clock: FixedClock;
  repoNames: Map<string, string>;
  data: DashboardData;
}

export interface WorldOptions {
  /** Fly infra rate (USD/sec). 0, the default, leaves infra cost out of it. */
  flyRate?: number;
  /** Where the fixed clock starts. */
  start?: Date;
  /** The console's pull-request re-check. Absent means it does not run at all. */
  prLookup?: ConsoleDataDeps['prLookup'];
}

export function world(o: WorldOptions = {}): World {
  const clock = new FixedClock(o.start ?? START);
  const store = new MemoryRunStore(clock);
  const activity = new MemoryActivityStore(clock);
  const tenant = new TenantStore(SECRET, undefined, () => clock.now());
  const repoNames = new Map<string, string>();
  const data = createDashboardData({
    store, activity, tenant, clock, repoNames, defaults: DEFAULTS,
    credential: new StaticCredential(false),
    flyRate: o.flyRate ?? 0,
    ...(o.prLookup ? { prLookup: o.prLookup } : {}),
  });
  return { store, activity, tenant, clock, repoNames, data };
}

/** Give `login` an installation, and teach the console the repo's name. */
export async function install(w: World, login: string, installationId: number, repos: Record<number, string>): Promise<void> {
  w.tenant.recordTermsAcceptance(login, CURRENT_TERMS_VERSION);
  w.tenant.linkInstallation(installationId, login);
  for (const [id, name] of Object.entries(repos)) {
    w.repoNames.set(id, name);
    await w.store.rememberRepoName(BigInt(id), name);
  }
}

const TO_PR: RunStatus[] = ['preparing', 'running', 'policy_check', 'publishing', 'pr_opened'];
const TO_NO_FIX: RunStatus[] = ['preparing', 'running', 'no_fix'];
const TO_BLOCKED: RunStatus[] = ['preparing', 'running', 'policy_check', 'policy_blocked'];

export interface SeedRun {
  installationId: number; repoId: number; issue: number; title: string;
  end?: 'pr' | 'no_fix' | 'blocked' | 'running'; costCents?: number; model?: string; durationMs?: number;
  /** The pull request number, when it differs from the issue number. */
  prNumber?: number;
  /** How far to move the clock first. 0 seeds a row sharing the previous row's
   *  instant, which is what exercises the id half of the keyset. */
  advanceMs?: number;
}

/**
 * Seed one run and walk it to `end`. Each run is a minute newer than the last,
 * so the feed order is unambiguous, and the clock advances by `durationMs`
 * mid-run so the machine-seconds aggregate has something real to total.
 */
export async function seedRun(w: World, o: SeedRun): Promise<string> {
  w.clock.advance(o.advanceMs ?? 60_000);
  const res = await w.store.insertRunIfNoActive({
    installationId: BigInt(o.installationId), repoId: BigInt(o.repoId), issueNumber: o.issue,
    triggerEventId: `te_${o.issue}`, baseBranch: 'main', model: o.model ?? 'claude-sonnet-5',
    budgetCents: 100, timeoutS: 600,
  });
  assert.equal(res.kind, 'created');
  const id = res.kind === 'created' ? res.run.id : '';
  if (o.costCents) await w.store.addCost(id, o.costCents);
  w.clock.advance(o.durationMs ?? 0);
  const path = o.end === 'no_fix' ? TO_NO_FIX
    : o.end === 'blocked' ? TO_BLOCKED
    : o.end === 'running' ? (['preparing', 'running'] as RunStatus[])
    : TO_PR;
  for (const to of path) {
    const last = to === path[path.length - 1];
    await w.store.transitionRun(id, to, last
      ? { report: { summary: o.title }, ...(o.end === undefined || o.end === 'pr' ? { prNumber: o.prNumber ?? o.issue } : {}) }
      : {});
  }
  return id;
}

export async function seedActivity(w: World, o: { account: string; repo: string; kind: ActivityKind; note: string; costCents?: number; advanceMs?: number }): Promise<void> {
  w.clock.advance(o.advanceMs ?? 60_000);
  await w.activity.record({
    account: o.account, repo: o.repo, kind: o.kind, ref: '1', costCents: o.costCents ?? 0,
    model: 'claude-sonnet-5', note: o.note,
  });
}

export const query = (over: Partial<RunsQuery> = {}): RunsQuery => ({ filter: 'all', limit: 25, ...over });

/**
 * The operator's read API over the same world, wired as main.ts wires it.
 *
 * Deliberately a separate object from `w.data`: the console's provider is
 * account-scoped and this one is not, and a test that could reach one through
 * the other would be testing the wrong thing.
 */
export function adminData(w: World): AdminData {
  return new AdminData(
    new MemoryAdminStore(w.store, w.activity, w.tenant, () => w.repoNames, () => w.clock.now()),
    w.tenant,
    () => w.clock.now(),
  );
}

/** Render a console page for `login`, as the HTTP layer would. */
export async function get(w: World, login: string, path: string, repos: string[] = []): Promise<string> {
  const deps = makeDeps(w.tenant, { install: { installed: true, repos, detail: '' } });
  deps.data = w.data;
  const res = fakeRes();
  await handleDashboard(fakeReq('GET', path, { login }) as IncomingMessage, res, deps);
  assert.equal(res.statusCode, 200);
  return res.body;
}
