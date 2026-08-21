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
import { handleDashboard, type DashboardDeps, type InstallStatus } from '../src/server/dashboard.ts';
import { TenantStore } from '../src/tenant/store.ts';
import { signCookie } from '../src/shared/crypto.ts';

const SECRET = 'test-session-secret';

/** A minimal async-iterable IncomingMessage carrying a form body. */
function fakeReq(method: string, path: string, opts: { login: string; body?: string }): IncomingMessage {
  const cookie = `qb_session=${signCookie(opts.login, SECRET)}`;
  const body = opts.body ?? '';
  async function* gen(): AsyncGenerator<Buffer> {
    if (body) yield Buffer.from(body, 'utf8');
  }
  const req = gen() as unknown as IncomingMessage & { url: string; method: string; headers: Record<string, string> };
  req.url = path;
  req.method = method;
  req.headers = { cookie, 'x-requested-with': 'fetch', 'content-type': 'application/x-www-form-urlencoded' };
  return req;
}

/** A ServerResponse stub that records the status code and whether it ended. */
function fakeRes(): ServerResponse & { statusCode: number; ended: boolean } {
  const res = {
    statusCode: 0,
    ended: false,
    headersSent: false,
    writeHead(status: number) { this.statusCode = status; this.headersSent = true; return this; },
    end() { this.ended = true; return this; },
  };
  return res as unknown as ServerResponse & { statusCode: number; ended: boolean };
}

function makeDeps(tenant: TenantStore, ownedRepos: string[]): DashboardDeps {
  return {
    tenant,
    sessionSecret: SECRET,
    publicUrl: 'http://localhost',
    installUrl: 'http://localhost/install',
    adminLogins: new Set<string>(),
    openSignup: true,
    clientId: 'cid',
    clientSecret: 'csecret',
    flyDefaults: { app: 'app', image: 'img' },
    verifyInstall: async (): Promise<InstallStatus> => ({ installed: true, repos: ownedRepos, detail: '' }),
    listModels: async () => [],
    // Unused on this code path; present to satisfy the type.
    mailer: { configured: false } as unknown as DashboardDeps['mailer'],
    data: {} as unknown as DashboardDeps['data'],
    alerts: {} as unknown as DashboardDeps['alerts'],
  };
}

test('POST /app/api/repo/enabled: a non-owner is rejected 403 and nothing is stored', async () => {
  const tenant = new TenantStore(SECRET);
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
  const tenant = new TenantStore(SECRET);
  const deps = makeDeps(tenant, ['alice/ownedrepo']);
  const req = fakeReq('POST', '/app/api/repo/enabled', { login: 'alice', body: 'repo=alice%2Fownedrepo&enabled=false' });
  const res = fakeRes();

  const handled = await handleDashboard(req, res, deps);
  assert.equal(handled, true);
  assert.equal(res.statusCode, 204);
  assert.equal(tenant.isRepoEnabled('alice/ownedrepo'), false);
});
