import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { verifyWebhook } from '../src/webhooks/verify.ts';
import { routeIssueEvent } from '../src/webhooks/route.ts';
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

const CFG = { slugs: ['quell:', 'fix:'] };

test('route: a new issue opened with a configured slug is the one automatic trigger', () => {
  assert.deepEqual(routeIssueEvent('issues', { action: 'opened', issue: { title: 'fix: crash', body: null } }, CFG), {
    source: 'slug_pattern',
    guidance: null,
  });
  assert.equal(routeIssueEvent('issues', { action: 'opened', issue: { title: 'just a question' } }, CFG), null);
});

test('route: the fix-me LABEL and the /fix command are both gone', () => {
  // A label fires on an action maintainers use for their own triage, so it
  // started runs nobody asked for. /fix was a third spelling of one behaviour.
  assert.equal(routeIssueEvent('issues', { action: 'labeled', label: { name: 'fix-me' }, issue: { title: 't' } }, CFG), null);
  assert.equal(
    routeIssueEvent('issue_comment', { action: 'created', comment: { body: '/fix the parser' }, issue: { title: 't' } }, CFG),
    null,
  );
  assert.equal(routeIssueEvent('issue_comment', { action: 'created', comment: { body: '/plan' }, issue: { title: 't' } }, CFG), null);
});

test('route: /build is the only command, and it carries trailing guidance', () => {
  assert.deepEqual(routeIssueEvent('issue_comment', { action: 'created', comment: { body: '/build' }, issue: { title: 't' } }, CFG), {
    source: 'command',
    guidance: null,
  });
  assert.deepEqual(
    routeIssueEvent('issue_comment', { action: 'created', comment: { body: '/build focus on the parser' }, issue: { title: 't' } }, CFG),
    { source: 'command', guidance: 'focus on the parser' },
  );
});

test('route: a command must BE the comment, not a word inside prose', () => {
  // Starting a run from a sentence is exactly the surprise this design removes.
  assert.equal(
    routeIssueEvent('issue_comment', { action: 'created', comment: { body: '/buildings are nice' }, issue: { title: 't' } }, CFG),
    null,
  );
  assert.equal(
    routeIssueEvent('issue_comment', { action: 'created', comment: { body: 'we should /build this' }, issue: { title: 't' } }, CFG),
    null,
  );
});

test('route: a pull request is never an issue trigger (PRs are issues in the GH model)', () => {
  assert.equal(routeIssueEvent('issues', { action: 'opened', issue: { title: 'fix: x', pull_request: {} } }, CFG), null);
  assert.equal(
    routeIssueEvent('issue_comment', { action: 'created', comment: { body: '/build' }, issue: { title: 't', pull_request: {} } }, CFG),
    null,
  );
});

test('route: turning slug triggering off removes the automatic start but keeps /build', () => {
  const off = { slugs: ['fix:'], slugTriggerEnabled: false };
  assert.equal(routeIssueEvent('issues', { action: 'opened', issue: { title: 'fix: crash' } }, off), null);
  assert.deepEqual(routeIssueEvent('issue_comment', { action: 'created', comment: { body: '/build' }, issue: { title: 't' } }, off), {
    source: 'command',
    guidance: null,
  });
});
