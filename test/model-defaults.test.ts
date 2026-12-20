/**
 * The account's model defaults are one setting, and a model only means anything
 * on the lane it belongs to.
 *
 * The Repositories card used to offer a Claude picker whatever the lane was,
 * under a line admitting that on a codex account the model that actually runs
 * is edited on another page: it let you set a model that would never be used.
 * These drive handleDashboard directly and assert what the user gets - the
 * catalog that follows the chosen lane, a lane you cannot pick without a
 * credential, one writer for the four fields, and a save that comes back to the
 * page it was posted from.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleDashboard } from '../src/console/router.ts';
import type { DashboardDeps } from '../src/console/types.ts';
import { TenantStore } from '../src/tenant/store.ts';
import { fakeReq, fakeRes, makeDeps } from './dashboard-harness.ts';

const CLAUDE = [
  { id: 'claude-opus-5', name: 'opus-5' },
  { id: 'claude-sonnet-5', name: 'sonnet-5' },
];

async function account(o: { lane?: 'claude' | 'codex'; lanes?: { claude: boolean; codex: boolean } } = {}): Promise<{
  tenant: TenantStore;
  deps: DashboardDeps;
}> {
  const tenant = new TenantStore('test-session-secret');
  await tenant.ensureAccount('alice');
  if (o.lane) await tenant.setDefaultLane('alice', o.lane);
  const deps = makeDeps(tenant, { install: { installed: true, repos: ['alice/api'], detail: '' } });
  deps.listModels = async () => ({ models: CLAUDE, source: 'account' });
  deps.listCodexModels = async () => [];
  deps.laneStatus = () => o.lanes ?? { claude: true, codex: true };
  return { tenant, deps };
}

async function page(deps: DashboardDeps, path: string): Promise<string> {
  const res = fakeRes();
  await handleDashboard(fakeReq('GET', path, { login: 'alice' }), res, deps);
  assert.equal(res.statusCode, 200);
  return res.body;
}

async function save(deps: DashboardDeps, body: string): Promise<{ status: number; location: string }> {
  const res = fakeRes();
  await handleDashboard(fakeReq('POST', '/app/api/lane', { login: 'alice', body }), res, deps);
  return { status: res.statusCode, location: String(res.headers['location'] ?? '') };
}

/** The defaults card on the Repositories page, without the rest of the page. */
function defaultsCard(html: string): string {
  const at = html.indexOf('Default model');
  assert.ok(at > 0, 'the Repositories page still has a default-model card');
  return html.slice(at, html.indexOf('At a glance'));
}

/** Whether a field wrapper is presented, by the id the form gives it. */
function shown(html: string, id: string): boolean {
  const m = new RegExp(`<div class="field" id="${id}"([^>]*)>`).exec(html);
  assert.ok(m, `${id} is on the page`);
  return !m[1]!.includes('hidden');
}

test('repositories: a codex account is offered the codex catalog, not a Claude one it would never use', async () => {
  const { deps } = await account({ lane: 'codex' });
  const card = defaultsCard(await page(deps, '/app/repositories'));

  assert.equal(shown(card, 'acct-codexmodelw'), true, 'the codex catalog is what is on offer');
  assert.equal(shown(card, 'acct-effortw'), true, 'along with the effort, which only applies to codex');
  assert.equal(shown(card, 'acct-modelw'), false, 'the Claude catalog is not');
  // And the card no longer sends the user elsewhere for the setting it is about.
  assert.ok(!card.includes('The lane and the Codex model live on'));
});

test('repositories: a claude account is offered the Claude catalog and no codex effort', async () => {
  const { deps } = await account({ lane: 'claude' });
  const card = defaultsCard(await page(deps, '/app/repositories'));

  assert.equal(shown(card, 'acct-modelw'), true);
  assert.equal(shown(card, 'acct-codexmodelw'), false);
  assert.equal(shown(card, 'acct-effortw'), false, 'reasoning effort means nothing on the Claude lane');
  assert.ok(card.includes('opus-5'), 'the live Anthropic catalog is what it lists');
});

test('repositories: a lane with no credential is offered but cannot be chosen', async () => {
  const { deps } = await account({ lane: 'claude', lanes: { claude: true, codex: false } });
  const card = defaultsCard(await page(deps, '/app/repositories'));

  assert.match(card, /<option value="codex"[^>]*disabled[^>]*>Codex \(OpenAI\) - not connected</);
  assert.doesNotMatch(card, /<option value="claude"[^>]*disabled/);
});

test('repositories: the card and the Connections one offer the same setting', async () => {
  const { deps } = await account({ lane: 'codex' });
  /** The fields the account-defaults form posts, in order. */
  const posted = (html: string): string[] => {
    const form = /<form method="POST" action="\/app\/api\/lane"[\s\S]*?<\/form>/.exec(html);
    assert.ok(form, 'the page has an account-defaults form');
    return [...form[0].matchAll(/<(?:select|input)[^>]*\bname="([^"]+)"/g)].map((m) => m[1]!).filter((n) => n !== 'to');
  };

  // One form, rendered on both pages: the same four fields with the same posted
  // names, so neither page can hold a setting the other cannot reach.
  const repos = posted(await page(deps, '/app/repositories'));
  assert.deepEqual(repos, ['defaultLane', 'model', 'codexModel', 'codexEffort']);
  assert.deepEqual(posted(await page(deps, '/app/connections')), repos);
});

test('saving the defaults writes all four fields and comes back to the page it was posted from', async () => {
  const { tenant, deps } = await account({ lane: 'claude' });

  const fromRepos = await save(
    deps,
    'to=%2Fapp%2Frepositories&defaultLane=codex&model=claude-opus-5&codexModel=gpt-5.6-sol&codexEffort=high',
  );
  assert.equal(fromRepos.status, 302);
  assert.equal(fromRepos.location, '/app/repositories?lane=ok', 'saving from Repositories does not bounce the user to Connections');
  assert.equal(tenant.getAccount('alice')?.defaultLane, 'codex');
  assert.equal(tenant.getAccountModel('alice'), 'claude-opus-5');
  assert.equal(tenant.getAccount('alice')?.codexModel, 'gpt-5.6-sol');
  assert.equal(tenant.getAccount('alice')?.codexEffort, 'high');

  const fromConn = await save(
    deps,
    'to=%2Fapp%2Fconnections&defaultLane=claude&model=claude-sonnet-5&codexModel=gpt-5.6-sol&codexEffort=high',
  );
  assert.equal(fromConn.location, '/app/connections?lane=ok');
  assert.equal(tenant.getAccountModel('alice'), 'claude-sonnet-5');
  // Switching lane keeps the other lane's model rather than discarding it.
  assert.equal(tenant.getAccount('alice')?.codexModel, 'gpt-5.6-sol');
});

test('saving the defaults refuses to be redirected off the console', async () => {
  const { deps } = await account();
  const away = await save(deps, 'to=https%3A%2F%2Fevil.example%2Fx&defaultLane=claude');
  assert.equal(away.location, '/app/connections?lane=ok', 'an off-app return lands on the default page');
});

test('a saved model the catalog no longer lists still shows, rather than reading as another choice', async () => {
  const { tenant, deps } = await account({ lane: 'claude' });
  await tenant.setAccountModel('alice', 'claude-opus-4-6'); // retired since it was chosen
  await tenant.setRepoSettings('alice/api', { accountLogin: 'alice', model: 'claude-haiku-4-1' });

  const html = await page(deps, '/app/repositories');
  const card = defaultsCard(html);
  assert.match(
    card,
    /<option value="claude-opus-4-6" selected>claude-opus-4-6 \(saved\)</,
    'the account default is still the selected option',
  );
  // Same for the per-repo modal, which shares one catalog across every row: a
  // repo pinned to a retired model must not open on a blank select, because
  // saving that form would silently drop the override.
  const modal = html.slice(html.indexOf('id="repomodal"'));
  assert.match(modal, /<option value="claude-haiku-4-1">claude-haiku-4-1 \(saved\)</);
});
