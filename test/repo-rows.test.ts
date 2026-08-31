/**
 * A repository row states one fact twice: the subtitle names what is
 * overridden, the pill says whether anything is. They used to be worked out
 * from two different lists, so a row could read "inherits defaults" on one line
 * and carry a Custom pill on the next, each right about half of the settings.
 *
 * These render the real page and assert the two can never disagree, whichever
 * setting a repo happens to carry.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleDashboard, type DashboardDeps } from '../src/server/dashboard.ts';
import { TenantStore } from '../src/tenant/store.ts';
import { CURRENT_TERMS_VERSION } from '../src/shared/terms.ts';
import type { RepoSettings } from '../src/tenant/store.ts';
import { fakeReq, fakeRes, makeDeps } from './dashboard-harness.ts';

interface Row { subtitle: string; pill: string }

/** Render Repositories for an account whose one repo carries `settings`. */
async function row(settings: Partial<RepoSettings>, lane: 'claude' | 'codex' = 'claude'): Promise<Row> {
  const tenant = new TenantStore('test-session-secret');
  tenant.recordTermsAcceptance('alice', CURRENT_TERMS_VERSION);
  tenant.ensureAccount('alice', 'test', {});
  tenant.setDefaultLane('alice', lane);
  tenant.setRepoSettings('alice/api', { accountLogin: 'alice', ...settings });
  const deps: DashboardDeps = makeDeps(tenant, { install: { installed: true, repos: ['alice/api'], detail: '' } });
  deps.listModels = async () => [];
  deps.listCodexModels = async () => [];
  const res = fakeRes();
  await handleDashboard(fakeReq('GET', '/app/repositories', { login: 'alice' }), res, deps);
  assert.equal(res.statusCode, 200);
  const html = res.body;
  const at = html.indexOf('data-repo="alice/api"');
  assert.ok(at > 0, 'the repository is on the page');
  const chunk = html.slice(at, html.indexOf('</div>', html.indexOf('rlstat', at)));
  const subtitle = /<div class="rltags">([^<]*)<\/div>/.exec(chunk);
  const pill = /<span class="pill \w+ rlpill"><span class="dot"><\/span>(\w+)</.exec(chunk);
  assert.ok(subtitle && pill, 'the row has a subtitle and a pill');
  return { subtitle: subtitle[1]!, pill: pill[1]! };
}

const INHERITS = 'inherits defaults';

test('repositories: a repo with no settings of its own inherits, and says so once', async () => {
  const r = await row({});
  assert.equal(r.subtitle, INHERITS);
  assert.equal(r.pill, 'Default');
});

test('repositories: every kind of override says custom AND says what it is', async () => {
  // One case per setting the store holds. Each has to reach BOTH halves of the
  // row: the ones that used to reach only one are why the row contradicted
  // itself, so this is the list that keeps them honest.
  const cases: Array<[string, Partial<RepoSettings>, string]> = [
    ['a claude model', { model: 'claude-opus-5' }, 'opus-5'],
    ['a model tier', { modelTier: 'opus' }, 'opus'],
    ['a per-run budget', { budgetCents: 40 }, '40¢/run'],
    ['its own slugs', { trigger: { slugs: ['quell:'] } }, 'slugs:quell:'],
    ['an auto-build choice', { autoBuild: false }, 'approve-first'],
    ['its own env', { env: { NODE_ENV: 'test' } }, 'own-env'],
    ['a repo token', { credential: { kind: 'anthropic_api_key', ciphertext: 'x', lastFour: '1234', updatedAt: new Date() } }, 'repo-token'],
    ['its own Fly app', { fly: { apiTokenCiphertext: 'x', app: 'a', image: 'i', lastFour: '1234' } }, 'own-fly'],
    ['a lane', { lane: 'codex' }, 'codex'],
    ['a codex model', { lane: 'codex', codexModel: 'gpt-5.6-sol' }, 'gpt-5.6-sol'],
    ['a codex effort', { lane: 'codex', effort: 'high' }, 'effort:high'],
  ];
  for (const [what, settings, expected] of cases) {
    const r = await row(settings);
    assert.equal(r.pill, 'Custom', `${what} makes the repo custom`);
    assert.ok(r.subtitle.includes(expected), `${what} is named in the subtitle (got "${r.subtitle}")`);
    assert.ok(!r.subtitle.includes(INHERITS), `${what} must not also claim to inherit`);
  }
});

test('repositories: a setting stored for the lane the repo is not on is still named', async () => {
  // The owner's case: a codex account with a Claude-lane setting. The subtitle
  // printed nothing for it while the pill counted it, so the row read
  // "inherits defaults" beside a Custom pill.
  const r = await row({ modelTier: 'opus' }, 'codex');
  assert.equal(r.pill, 'Custom');
  assert.ok(r.subtitle.includes('opus'), `the setting is named (got "${r.subtitle}")`);
  assert.ok(!r.subtitle.includes(INHERITS));

  const both = await row({ lane: 'codex', codexModel: 'gpt-5.6-sol', model: 'claude-opus-5' });
  assert.ok(both.subtitle.includes('gpt-5.6-sol'), 'the model this repo will run leads');
  assert.ok(both.subtitle.includes('claude:opus-5'), 'and the one stored for the other lane is named as such');
});

test('repositories: a disabled repo says off, whatever it overrides', async () => {
  const r = await row({ enabled: false, budgetCents: 40 });
  assert.equal(r.pill, 'Off');
  assert.ok(r.subtitle.includes('40¢/run'), 'and still says what it overrides');
});
