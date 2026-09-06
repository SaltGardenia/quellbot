/**
 * A review, CI triage or reply gets a detail page like any other feed row.
 *
 * These live in the activity ledger rather than in `runs`, and the console used
 * to answer "Run not found" for every one of them, on rows the account plainly
 * owns. The lookup now falls back to activity, so this holds the two halves
 * that matter: that it resolves at all, and that falling back did not open a
 * hole in tenant isolation.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { world, install, seedActivity, get } from './console-world.ts';

test('a review resolves on the detail page instead of "Run not found"', async () => {
  const w = world();
  await install(w, 'acme', 1, { 10: 'acme/api' });
  await seedActivity(w, { account: 'acme', repo: 'acme/api', kind: 'review', note: 'Reviewed pull request #7', costCents: 12 });
  const [row] = await w.activity.list('acme');
  assert.ok(row, 'the activity was seeded');

  const detail = await w.data.run('acme', false, row.id);
  assert.ok(detail, 'the console resolves an activity id');
  assert.equal(detail.kind, 'review');
  assert.equal(detail.repo, 'acme/api');
  assert.equal(detail.costCents, 12);
  // No pipeline ran for a review, so these stay empty rather than being faked.
  assert.deepEqual(detail.events, []);
  assert.equal(detail.policyVerdict, null);
  assert.equal(detail.branchName, null);
});

test('the detail page renders the review without a pipeline or policy gate', async () => {
  const w = world();
  await install(w, 'acme', 1, { 10: 'acme/api' });
  await seedActivity(w, { account: 'acme', repo: 'acme/api', kind: 'ci_triage', note: 'Explained a failed build' });
  const [row] = await w.activity.list('acme');
  const html = await get(w, 'acme', `/app/run/${row!.id}`, ['acme/api']);

  assert.doesNotMatch(html, /Run not found/, 'the row the account owns is not reported missing');
  assert.match(html, /Explained a failed build/);
  assert.match(html, /CI TRIAGE/);
  // The fix layout's cards would be empty and misleading here.
  assert.doesNotMatch(html, /Policy gate/);
});

test('one account cannot open another account\'s activity', async () => {
  const w = world();
  await install(w, 'acme', 1, { 10: 'acme/api' });
  await install(w, 'other', 2, { 20: 'other/api' });
  await seedActivity(w, { account: 'acme', repo: 'acme/api', kind: 'reply', note: 'Answered a mention' });
  const [row] = await w.activity.list('acme');

  // Indistinguishable from a row that does not exist: not an error, not a leak.
  assert.equal(await w.data.run('other', false, row!.id), null);
  const html = await get(w, 'other', `/app/run/${row!.id}`, ['other/api']);
  assert.match(html, /Run not found/);
  assert.doesNotMatch(html, /Answered a mention/, 'no detail of another tenant leaks into the page');
});
