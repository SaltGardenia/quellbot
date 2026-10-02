/**
 * The tenant store over its repository: a write is stored before it is
 * visible, a write the repository refuses is reported to the caller and
 * changes nothing, and the codex chain swap lets exactly one writer win.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import { MemoryTenantRepository } from '../src/adapters/memory/tenant.ts';
import { TenantStore } from '../src/tenant/store.ts';
import { handleDashboard } from '../src/console/router.ts';
import type { TenantRepository } from '../src/ports/index.ts';
import { fakeReq, fakeRes, makeDeps, SECRET } from './dashboard-harness.ts';

/** A memory repository whose writes all fail while `down` is set, like a database that went away. */
class FlakyRepository extends MemoryTenantRepository {
  down = false;
  private check(): void {
    if (this.down) throw new Error('connection refused');
  }
  override async saveAccount(...a: Parameters<TenantRepository['saveAccount']>): Promise<void> {
    this.check();
    return super.saveAccount(...a);
  }
  override async saveCredential(...a: Parameters<TenantRepository['saveCredential']>): Promise<void> {
    this.check();
    return super.saveCredential(...a);
  }
  override async saveTriggers(...a: Parameters<TenantRepository['saveTriggers']>): Promise<void> {
    this.check();
    return super.saveTriggers(...a);
  }
  override async saveRepoSettings(...a: Parameters<TenantRepository['saveRepoSettings']>): Promise<void> {
    this.check();
    return super.saveRepoSettings(...a);
  }
  override async swapCodexCredential(...a: Parameters<TenantRepository['swapCodexCredential']>) {
    this.check();
    return super.swapCodexCredential(...a);
  }
}

test('tenant store: every write is stored by the time it resolves, so a fresh store reads it back', async () => {
  const repo = new MemoryTenantRepository();
  const a = new TenantStore(SECRET, repo);
  await a.ensureAccount('Acme', { email: 'ops@acme.test' });
  await a.setAccountCredential('acme', 'anthropic_api_key', 'sk-ant-1234');
  await a.setCodexCredential('acme', 'openai_api_key', 'sk-oa-5678');
  await a.setAccountFly('acme', 'fly-token-9999', 'qb-acme', 'img');
  await a.setAccountTriggers('acme', { slugOn: false, slugs: ['go:'], autoBuild: false, labelingOn: false });
  await a.setRepoSettings('Acme/API', { lane: 'codex', accountLogin: 'acme' });
  await a.setBudget('acme', { monthlyCapCents: 1234 });
  await a.linkInstallation(7, 'ACME');

  const b = new TenantStore(SECRET, repo);
  await b.load();
  assert.equal(b.getAccount('acme')?.email, 'ops@acme.test');
  assert.equal(b.resolveCredential('acme', 'x/y')?.secret, 'sk-ant-1234');
  assert.equal(b.resolveCodexCredential('acme')?.secret, 'sk-oa-5678');
  assert.equal(b.resolveFly('acme', 'x/y')?.app, 'qb-acme');
  assert.deepEqual(b.getAccountTriggers('acme').slugs, ['go:']);
  assert.equal(b.getLane('acme', 'acme/api'), 'codex');
  assert.equal(b.getBudget('acme', { monthlyCapCents: 1, maxModelCallsPerRun: 1 }).monthlyCapCents, 1234);
  assert.equal(b.accountForInstallation(7), 'acme');
});

test('tenant store: a write the repository refuses rejects, and the store keeps what is stored', async () => {
  const repo = new FlakyRepository();
  const t = new TenantStore(SECRET, repo);
  await t.setAccountTriggers('acme', { slugOn: true, slugs: ['old:'], autoBuild: true, labelingOn: true });
  await t.setAccountCredential('acme', 'anthropic_api_key', 'sk-ant-keep');

  repo.down = true;
  await assert.rejects(t.setAccountTriggers('acme', { slugOn: true, slugs: ['new:'], autoBuild: true, labelingOn: true }), /refused/);
  await assert.rejects(t.setAccountCredential('acme', 'anthropic_api_key', 'sk-ant-lost'), /refused/);
  await assert.rejects(t.setPrReview('acme', false, 100), /refused/);
  await assert.rejects(t.setRepoSettings('acme/api', { enabled: false }), /refused/);

  assert.deepEqual(t.getAccountTriggers('acme').slugs, ['old:'], 'the triggers in force are the stored ones');
  assert.equal(t.resolveCredential('acme', 'x/y')?.secret, 'sk-ant-keep');
  assert.equal(t.getPrReview('acme').on, true);
  assert.equal(t.isRepoEnabled('acme/api'), true);

  // The failure did not jam the account: the next write goes through.
  repo.down = false;
  await t.setPrReview('acme', false, 100);
  assert.equal(t.getPrReview('acme').on, false);
});

test('tenant store: saves of different fields of one account at once both land', async () => {
  const repo = new MemoryTenantRepository();
  const t = new TenantStore(SECRET, repo);
  await Promise.all([t.setDefaultLane('acme', 'codex'), t.setAccountModel('acme', 'claude-opus-5'), t.setCiTriage('acme', false)]);
  const again = new TenantStore(SECRET, repo);
  await again.load();
  assert.equal(again.getLane('acme', 'x/y'), 'codex');
  assert.equal(again.getAccountModel('acme'), 'claude-opus-5');
  assert.equal(again.getCiTriage('acme').on, false);
});

test('tenant store: two instances refreshing one chain, exactly one stores it, and the other sees the winner', async () => {
  const repo = new MemoryTenantRepository();
  const a = new TenantStore(SECRET, repo);
  await a.setCodexCredential('acme', 'chatgpt_token', 'chain-0');
  const b = new TenantStore(SECRET, repo);
  await b.load();

  const [wonA, wonB] = await Promise.all([
    a.updateCodexSecretIfUnchanged('acme', 'chain-0', 'chain-from-a'),
    b.updateCodexSecretIfUnchanged('acme', 'chain-0', 'chain-from-b'),
  ]);
  assert.equal(Number(wonA) + Number(wonB), 1, 'exactly one swap wins');
  const winner = wonA ? 'chain-from-a' : 'chain-from-b';
  assert.equal(a.resolveCodexCredential('acme')?.secret, winner);
  assert.equal(b.resolveCodexCredential('acme')?.secret, winner, 'the loser now holds the newer chain');
});

test('tenant store: a swap clears a rejection latch, and a refused swap leaves the chain alone', async () => {
  const repo = new FlakyRepository();
  const t = new TenantStore(SECRET, repo);
  await t.setCodexCredential('acme', 'chatgpt_token', 'chain-0');
  await t.markCodexRejected('acme');
  assert.ok(t.codexRejectedAt('acme'));
  assert.equal(await t.updateCodexSecretIfUnchanged('acme', 'chain-0', 'chain-1'), true);
  assert.equal(t.codexRejectedAt('acme'), null);

  repo.down = true;
  await assert.rejects(t.updateCodexSecretIfUnchanged('acme', 'chain-1', 'chain-2'));
  assert.equal(t.resolveCodexCredential('acme')?.secret, 'chain-1');
});

test('console: a settings form the store cannot keep says it was not saved', async () => {
  const repo = new FlakyRepository();
  const tenant = new TenantStore(SECRET, repo);
  await tenant.ensureAccount('octocat');
  repo.down = true;

  const res = fakeRes();
  await handleDashboard(
    fakeReq('POST', '/app/api/triggers', { login: 'octocat', body: 'slugOn=on&slugs=go%3A' }) as IncomingMessage,
    res,
    makeDeps(tenant),
  );
  assert.equal(res.statusCode, 503);
  assert.match(res.body, /Not saved/);
  assert.deepEqual(tenant.getAccountTriggers('octocat').slugs, ['quell:', 'build:', 'fix:']);

  const xhr = fakeRes();
  await handleDashboard(
    fakeReq('POST', '/app/api/repo/enabled', { login: 'octocat', body: 'repo=octocat%2Fapp&enabled=false', xhr: true }),
    xhr,
    makeDeps(tenant, { install: { installed: true, repos: ['octocat/app'], detail: '' } }),
  );
  assert.equal(xhr.statusCode, 503);
  assert.equal(tenant.isRepoEnabled('octocat/app'), true);
});
