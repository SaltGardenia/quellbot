import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { verifyWebhook, routeIssueEvent } from '../src/server/webhook.ts';
import { MemoryRunStore } from '../src/adapters/memory/store.ts';
import { FixedClock } from './helpers.ts';

const SECRET = 'whsec';
function sign(body: string): string {
  return 'sha256=' + createHmac('sha256', SECRET).update(body).digest('hex');
}

test('webhook: forged signature rejected with no side effects (INV-1, AC-002-5)', () => {
  const v = verifyWebhook(SECRET, '{}', { signature256: 'sha256=bad', event: 'issues', deliveryGuid: 'g1' });
  assert.deepEqual(v, { ok: false, status: 401, reason: 'bad_signature' });
});

test('webhook: missing delivery id rejected', () => {
  const body = '{}';
  const v = verifyWebhook(SECRET, body, { signature256: sign(body), event: 'issues', deliveryGuid: undefined });
  assert.deepEqual(v, { ok: false, status: 401, reason: 'missing_delivery' });
});

test('webhook: valid signature accepted', () => {
  const body = '{"action":"labeled"}';
  const v = verifyWebhook(SECRET, body, { signature256: sign(body), event: 'issues', deliveryGuid: 'g1' });
  assert.deepEqual(v, { ok: true });
});

test('webhook: replayed delivery GUID yields exactly one claim (INV-7, AC-001-3)', async () => {
  const store = new MemoryRunStore(new FixedClock(new Date('2026-08-17T00:00:00Z')));
  assert.equal(await store.claimDelivery('same-guid'), true);
  assert.equal(await store.claimDelivery('same-guid'), false);
  assert.equal(await store.claimDelivery('other-guid'), true);
});

const CFG = { triggerLabel: 'fix-me', slugs: ['fix:'], command: '/fix' };

test('route: labeled issue with trigger label', () => {
  const r = routeIssueEvent('issues', { action: 'labeled', label: { name: 'fix-me' }, issue: { title: 't' } }, CFG);
  assert.deepEqual(r, { source: 'label', guidance: null });
});

test('route: wrong label ignored', () => {
  assert.equal(routeIssueEvent('issues', { action: 'labeled', label: { name: 'bug' }, issue: { title: 't' } }, CFG), null);
});

test('route: labeled PR ignored (PRs are issues in GH model)', () => {
  assert.equal(
    routeIssueEvent('issues', { action: 'labeled', label: { name: 'fix-me' }, issue: { title: 't', pull_request: {} } }, CFG),
    null,
  );
});

test('route: opened issue with slug in title', () => {
  const r = routeIssueEvent('issues', { action: 'opened', issue: { title: 'fix: crash', body: null } }, CFG);
  assert.deepEqual(r, { source: 'slug_pattern', guidance: null });
});

test('route: opened issue without slug ignored', () => {
  assert.equal(routeIssueEvent('issues', { action: 'opened', issue: { title: 'just a question' } }, CFG), null);
});

test('route: /fix command captures trailing guidance', () => {
  const r = routeIssueEvent('issue_comment', { action: 'created', comment: { body: '/fix focus on the parser' }, issue: { title: 't' } }, CFG);
  assert.deepEqual(r, { source: 'command', guidance: 'focus on the parser' });
});

test('route: bare /fix has null guidance', () => {
  const r = routeIssueEvent('issue_comment', { action: 'created', comment: { body: '/fix' }, issue: { title: 't' } }, CFG);
  assert.deepEqual(r, { source: 'command', guidance: null });
});
