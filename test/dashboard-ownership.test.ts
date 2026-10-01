/**
 * Cross-tenant write guard on the repo-settings endpoints. These take `repo`
 * straight from the request body and write per-repo overrides (env, credential,
 * model, enabled) that the run pipeline later consumes, so a signed-in user must
 * only ever be able to write settings for a repo their own account owns. This
 * drives handleDashboard directly (it is exported and network-free) with a fake
 * install check, and asserts a non-owner's write is rejected and stores nothing.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { handleDashboard } from '../src/console/router.ts';
import type { DashboardDeps, InstallStatus } from '../src/console/types.ts';
import { TenantStore } from '../src/tenant/store.ts';
import { sessionCookieValue } from '../src/console/session.ts';
import { fakeData, linkedAsset } from './dashboard-harness.ts';

const SECRET = 'test-session-secret';

/**
 * A store that holds the signed-in user's account. Without it the session is
 * refused before any handler runs, and the ownership assertions below would
 * pass for the wrong reason.
 */
function tenantWithAccount(login: string): TenantStore {
  const tenant = new TenantStore(SECRET);
  tenant.ensureAccount(login);
  return tenant;
}

/** A minimal async-iterable IncomingMessage carrying a form body. */
function fakeReq(method: string, path: string, opts: { login: string; body?: string }): IncomingMessage {
  const cookie = `qb_session=${sessionCookieValue(opts.login, SECRET)}`;
  const body = opts.body ?? '';
  async function* gen(): AsyncGenerator<Buffer> {
    if (body) yield Buffer.from(body, 'utf8');
  }
  const req = gen() as unknown as IncomingMessage & { url: string; method: string; headers: Record<string, string> };
  req.url = path;
  req.method = method;
  // Origin is required on /app POSTs now: every browser sends it on a POST, so
  // its absence is not a real browser request and is refused.
  req.headers = { cookie, origin: 'http://localhost', 'x-requested-with': 'fetch', 'content-type': 'application/x-www-form-urlencoded' };
  return req;
}

/** A ServerResponse stub that records the status code, body, and whether it ended. */
function fakeRes(): ServerResponse & { statusCode: number; ended: boolean; body: string } {
  const res = {
    statusCode: 0,
    ended: false,
    body: '',
    headersSent: false,
    writeHead(status: number) {
      this.statusCode = status;
      this.headersSent = true;
      return this;
    },
    end(chunk?: string) {
      if (chunk) this.body += chunk;
      this.ended = true;
      return this;
    },
  };
  return res as unknown as ServerResponse & { statusCode: number; ended: boolean; body: string };
}

function makeDeps(tenant: TenantStore, ownedRepos: string[]): DashboardDeps {
  return {
    tenant,
    sessionSecret: SECRET,
    publicUrl: 'http://localhost',
    installUrl: 'http://localhost/install',
    clientId: 'cid',
    clientSecret: 'csecret',
    flyDefaults: { app: 'app', image: 'img' },
    verifyInstall: async (): Promise<InstallStatus> => ({ installed: true, repos: ownedRepos, detail: '' }),
    listModels: async () => [],
    listCodexModels: async () => [],
    createConnectCode: () => ({ code: 'TEST-CODE', expiresInSec: 600 }),
    laneStatus: () => ({ claude: true, codex: false }),
    // Unused on this code path; present to satisfy the type.
    data: fakeData(),
    alerts: {} as unknown as DashboardDeps['alerts'],
  };
}

test('POST /app/api/repo/enabled: a non-owner is rejected 403 and nothing is stored', async () => {
  const tenant = tenantWithAccount('alice');
  const deps = makeDeps(tenant, ['alice/ownedrepo']); // alice does NOT own someoneelse/repo
  const req = fakeReq('POST', '/app/api/repo/enabled', { login: 'alice', body: 'repo=someoneelse%2Frepo&enabled=false' });
  const res = fakeRes();

  const handled = await handleDashboard(req, res, deps);
  assert.equal(handled, true);
  assert.equal(res.statusCode, 403);
  // The TenantStore must be untouched: no override row for the victim's repo.
  assert.deepEqual(tenant.getRepoSettings('someoneelse/repo'), {});
  assert.equal(tenant.isRepoEnabled('someoneelse/repo'), true); // still default-enabled, not disabled by the attacker
});

test('POST /app/api/repo/enabled: an owner can toggle their own repo', async () => {
  const tenant = tenantWithAccount('alice');
  const deps = makeDeps(tenant, ['alice/ownedrepo']);
  const req = fakeReq('POST', '/app/api/repo/enabled', { login: 'alice', body: 'repo=alice%2Fownedrepo&enabled=false' });
  const res = fakeRes();

  const handled = await handleDashboard(req, res, deps);
  assert.equal(handled, true);
  assert.equal(res.statusCode, 204);
  assert.equal(tenant.isRepoEnabled('alice/ownedrepo'), false);
});

test('GET /app/repositories: the repo list stays scrollable past the .card.p0 override', async () => {
  // #repolist carries classes "card p0 repolist". `.card.p0` sets `overflow:hidden`
  // with specificity (0,2,0), which beats a bare `.repolist{overflow-y:auto}` rule
  // (0,1,0) regardless of source order, silently clipping the list to max-height
  // with no way to scroll to the rest. The scroll rule must outrank it (e.g. via
  // the #repolist id) or repos past the fold become unreachable.
  const tenant = tenantWithAccount('alice');
  const deps = makeDeps(tenant, ['alice/ownedrepo']);
  deps.alerts = {
    unreadCount: async () => 0,
    list: async () => [],
  } as unknown as DashboardDeps['alerts'];
  const req = fakeReq('GET', '/app/repositories', { login: 'alice' });
  const res = fakeRes();

  const handled = await handleDashboard(req, res, deps);
  assert.equal(handled, true);
  assert.equal(res.statusCode, 200);
  // The rules live in the stylesheet the page links, so read that as the
  // browser would.
  const css = (await linkedAsset(res.body, 'css')).body;
  const cardP0 = /\.card\.p0\{[^}]*overflow:hidden[^}]*\}/.exec(css);
  const repolist = /(#repolist(?:\.repolist)?|\.repolist)\{[^}]*overflow-y:auto[^}]*\}/.exec(css);
  assert.ok(cardP0, 'expected the .card.p0 overflow:hidden rule to still exist');
  assert.ok(repolist, 'expected an overflow-y:auto rule for the repo list');
  const repolistSelector = repolist[1] ?? '';
  const hasId = repolistSelector.includes('#repolist');
  const classCount = (repolistSelector.match(/\./g) || []).length;
  assert.ok(
    hasId || classCount >= 2,
    `repo list scroll rule "${repolistSelector}" must be at least as specific as ".card.p0" or it gets overridden`,
  );
});
