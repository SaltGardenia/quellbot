/**
 * Deep links survive sign-in: signed out -> sign-in -> consent -> the page.
 *
 * A visitor who opens a console link while signed out should land on that
 * page, not on the overview. The destination rides a short-lived `qb_next`
 * cookie through the OAuth round trip and the consent step, and only
 * console-local paths are ever honored, or this is an open redirect.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ServerResponse } from 'node:http';
import { handleDashboard, safeAppPath } from '../src/server/dashboard.ts';
import { setSecurityHeaders } from '../src/server/headers.ts';
import { TenantStore } from '../src/tenant/store.ts';
import { fakeReq, fakeRes, makeDeps, SECRET } from './dashboard-harness.ts';

const DEEP = '/app/runs?filter=fixes';

test('next: signed out, the sign-in button carries the page the visitor asked for', async () => {
  const res = fakeRes();
  await handleDashboard(fakeReq('GET', DEEP), res, makeDeps(new TenantStore(SECRET)));
  assert.equal(res.statusCode, 200);
  assert.ok(res.body.includes(`/auth/github?next=${encodeURIComponent(DEEP)}`));
});

test('next: /auth/github keeps a console-local next and drops an off-site one', async () => {
  const deps = makeDeps(new TenantStore(SECRET));
  const ok = fakeRes();
  await handleDashboard(fakeReq('GET', `/auth/github?next=${encodeURIComponent(DEEP)}`), ok, deps);
  assert.equal(ok.statusCode, 302);
  assert.match(String(ok.headers['location']), /^https:\/\/github\.com\/login\/oauth\/authorize/);
  assert.ok(JSON.stringify(ok.headers['set-cookie']).includes('qb_next='));

  for (const offsite of ['https://evil.example/app', '//evil.example/app']) {
    const bad = fakeRes();
    await handleDashboard(fakeReq('GET', `/auth/github?next=${encodeURIComponent(offsite)}`), bad, deps);
    assert.equal(bad.statusCode, 302);
    assert.ok(!JSON.stringify(bad.headers['set-cookie'] ?? []).includes('qb_next='), `${offsite} is not remembered`);
  }
});

test('next: accepting the terms forwards to the pending page, not the overview', async () => {
  const tenant = new TenantStore(SECRET);
  tenant.ensureAccount('newcomer', 'oauth');
  const res = fakeRes();
  const req = fakeReq('POST', '/app/consent', {
    login: 'newcomer',
    body: 'agree=yes',
    extraCookies: `qb_next=${encodeURIComponent(DEEP)}`,
  });
  await handleDashboard(req, res, makeDeps(tenant));
  assert.equal(res.statusCode, 302);
  assert.equal(res.headers['location'], DEEP);
  // The destination is honored once: the cookie is cleared with the redirect.
  assert.ok(JSON.stringify(res.headers['set-cookie']).includes('qb_next=;'));
});

test('csp: forms may only post back to the console itself', () => {
  const res = fakeRes();
  setSecurityHeaders(res as unknown as ServerResponse, true);
  const csp = String(res.headers['content-security-policy']);
  assert.match(csp, /form-action 'self'(;|$)/);
});

test('safeAppPath: only printable console-local paths survive', () => {
  assert.equal(safeAppPath(DEEP), DEEP);
  assert.equal(safeAppPath('/app'), '/app');
  assert.equal(safeAppPath('https://evil.example/app'), null);
  assert.equal(safeAppPath('//evil.example/app'), null);
  assert.equal(safeAppPath('/elsewhere'), null);
  assert.equal(safeAppPath('/app/x\r\nSet-Cookie: hax'), null);
  assert.equal(safeAppPath(''), null);
  assert.equal(safeAppPath(null), null);
  assert.equal(safeAppPath(undefined), null);
  assert.equal(safeAppPath('/app/' + 'a'.repeat(600)), null);
});
