/**
 * "Waiting on your review" must mean what it says.
 *
 * A run reaches `pr_opened` and stays there forever: that status records how
 * the run ENDED, not whether anybody still has to look at the pull request. On
 * its own it kept the Overview asking for a review of things the owner merged
 * days ago. These drive the real provider against the memory adapters and
 * assert the behaviour the console gets: merged and closed pull requests leave
 * the card and the tile together, a reopened one comes back, the re-check is
 * bounded, and a GitHub failure never hides a pull request that is genuinely
 * waiting on someone.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { PrState } from '../src/domain/types.ts';
import { routePrOutcome } from '../src/server/webhook.ts';
import { get, install, query, seedRun, world, type World, type WorldOptions } from './console-world.ts';

/** An account with one repo and one pull request waiting on it. */
async function acmeWithOnePr(o: WorldOptions = {}): Promise<{ w: World; runId: string }> {
  const w = world(o);
  await install(w, 'acme', 7, { 100: 'acme/api' });
  const runId = await seedRun(w, { installationId: 7, repoId: 100, issue: 1, title: 'Fix the parser', end: 'pr' });
  return { w, runId };
}

/** What the `pull_request` webhook does, minus the HTTP and the signature. */
async function deliverPrEvent(w: World, o: { installationId: number; repoId: number; prNumber: number; action: string; merged?: boolean }): Promise<void> {
  const state = routePrOutcome('pull_request', { action: o.action, pull_request: { ...(o.merged === undefined ? {} : { merged: o.merged }) } });
  if (!state) return;
  await w.store.setPrState({
    installationId: BigInt(o.installationId), repoId: BigInt(o.repoId), prNumber: o.prNumber, state, at: w.clock.now(),
  });
}

test('waiting: a merged pull request leaves the card and the tile, and stays in the feed', async () => {
  const { w, runId } = await acmeWithOnePr();

  const before = await w.data.snapshot('acme', false);
  assert.equal(before.waiting.length, 1, 'an open pull request is waiting on someone');
  assert.equal(before.waitingTotal, 1, 'and the tile says so');

  await deliverPrEvent(w, { installationId: 7, repoId: 100, prNumber: 1, action: 'closed', merged: true });

  const after = await w.data.snapshot('acme', false);
  assert.deepEqual(after.waiting, [], 'a merged pull request is not a review request');
  assert.equal(after.waitingTotal, 0, 'and the number agrees with the list');

  // It is still history: the run happened, cost money, and opened a PR.
  const feed = await w.data.runs('acme', false, query());
  assert.deepEqual(feed.rows.map((r) => r.id), [runId], 'the run stays in the runs feed');
  assert.equal(feed.counts.all, 1, 'and still counts as a run');
  const detail = await w.data.run('acme', false, runId);
  assert.equal(detail?.prState, 'merged', 'the run detail knows what became of it');
});

test('waiting: a closed, unmerged pull request drops out the same way', async () => {
  const { w, runId } = await acmeWithOnePr();
  await deliverPrEvent(w, { installationId: 7, repoId: 100, prNumber: 1, action: 'closed', merged: false });

  const snap = await w.data.snapshot('acme', false);
  assert.deepEqual(snap.waiting, [], 'nobody has to review a pull request that was dropped');
  assert.equal(snap.waitingTotal, 0);
  assert.equal((await w.data.run('acme', false, runId))?.prState, 'closed');
  assert.equal((await w.data.runs('acme', false, query())).rows.length, 1, 'still in the feed');
});

test('waiting: reopening a pull request brings it back', async () => {
  const { w } = await acmeWithOnePr();
  await deliverPrEvent(w, { installationId: 7, repoId: 100, prNumber: 1, action: 'closed', merged: false });
  assert.equal((await w.data.snapshot('acme', false)).waitingTotal, 0);

  await deliverPrEvent(w, { installationId: 7, repoId: 100, prNumber: 1, action: 'reopened' });

  const snap = await w.data.snapshot('acme', false);
  assert.equal(snap.waitingTotal, 1, 'it wants a review again');
  assert.equal(snap.waiting[0]?.prNumber, 1);
});

test('waiting: an event for one tenant never rewrites another tenant\'s row', async () => {
  const w = world();
  await install(w, 'acme', 7, { 100: 'acme/api' });
  await install(w, 'globex', 8, { 100: 'globex/api' });
  // Same repo id and the same PR number on both sides: only the installation
  // tells them apart, so this is exactly the collision isolation has to survive.
  await seedRun(w, { installationId: 7, repoId: 100, issue: 4, title: 'acme work', end: 'pr', prNumber: 9 });
  await seedRun(w, { installationId: 8, repoId: 100, issue: 4, title: 'globex work', end: 'pr', prNumber: 9 });

  await deliverPrEvent(w, { installationId: 7, repoId: 100, prNumber: 9, action: 'closed', merged: true });

  assert.equal((await w.data.snapshot('acme', false)).waitingTotal, 0, 'acme\'s pull request was merged');
  assert.equal((await w.data.snapshot('globex', false)).waitingTotal, 1, 'globex\'s was not touched');
  assert.equal((await w.data.snapshot('globex', false)).waiting[0]?.title, 'globex work');
});

test('waiting: only the actions that say something change the state', () => {
  assert.equal(routePrOutcome('pull_request', { action: 'closed', pull_request: { merged: true } }), 'merged');
  assert.equal(routePrOutcome('pull_request', { action: 'closed', pull_request: { merged: false } }), 'closed');
  assert.equal(routePrOutcome('pull_request', { action: 'closed', pull_request: {} }), 'closed', 'no merged flag means it was dropped');
  assert.equal(routePrOutcome('pull_request', { action: 'reopened' }), 'open');
  // Everything else says nothing about the outcome, and must not be read as one.
  for (const action of ['opened', 'synchronize', 'ready_for_review', 'labeled', 'edited']) {
    assert.equal(routePrOutcome('pull_request', { action }), null, `${action} is not an outcome`);
  }
  assert.equal(routePrOutcome('issues', { action: 'closed' }), null, 'a closed ISSUE is not a closed pull request');
});

test('waiting: the card only re-checks rows nobody has asked about recently', async () => {
  const asked: number[] = [];
  const { w } = await acmeWithOnePr({ prLookup: async (pr) => { asked.push(pr.prNumber); return 'open'; } });

  await w.data.snapshot('acme', false);
  assert.deepEqual(asked, [1], 'a row nothing has ever told us about is verified once');

  await w.data.snapshot('acme', false);
  assert.deepEqual(asked, [1], 'and a page refresh a moment later asks GitHub nothing');

  // Once the answer is old enough to be worth doubting, it is asked again.
  w.clock.advance(11 * 60_000);
  await w.data.snapshot('acme', false);
  assert.deepEqual(asked, [1, 1], 'a stale answer is re-checked');
});

test('waiting: the re-check finds what the webhook missed, and persists it', async () => {
  // Nothing ever delivered the merge (the App was installed after it, or the
  // delivery was dropped): the row still reads as open until someone looks.
  let asked = 0;
  const { w, runId } = await acmeWithOnePr({ prLookup: async (): Promise<PrState> => { asked += 1; return 'merged'; } });

  const snap = await w.data.snapshot('acme', false);
  assert.equal(asked, 1);
  assert.deepEqual(snap.waiting, [], 'the merged pull request leaves the card on this very render');
  assert.equal(snap.waitingTotal, 0, 'and the tile beside it agrees');
  assert.equal((await w.data.run('acme', false, runId))?.prState, 'merged', 'what was learnt was kept');
});

test('waiting: a GitHub failure leaves the pull request on the card', async () => {
  const { w } = await acmeWithOnePr({ prLookup: async () => { throw new Error('502 Bad Gateway'); } });

  const snap = await w.data.snapshot('acme', false);
  assert.equal(snap.waitingTotal, 1, 'an outage is not evidence that a pull request was merged');
  assert.equal(snap.waiting.length, 1, 'so it is still shown, exactly as before');

  const html = await get(w, 'acme', '/app');
  assert.ok(html.includes('Fix the parser'), 'and the page renders rather than failing with it');
});

test('waiting: the card lists only what still needs the owner', async () => {
  const w = world();
  await install(w, 'acme', 7, { 100: 'acme/api' });
  await seedRun(w, { installationId: 7, repoId: 100, issue: 1, title: 'still open', end: 'pr' });
  await seedRun(w, { installationId: 7, repoId: 100, issue: 2, title: 'already merged', end: 'pr' });
  await deliverPrEvent(w, { installationId: 7, repoId: 100, prNumber: 2, action: 'closed', merged: true });

  const html = await get(w, 'acme', '/app');
  const card = html.slice(html.indexOf('Waiting on your review'), html.indexOf('Live activity'));
  assert.ok(card.includes('still open'), 'the open pull request is on the card');
  assert.ok(!card.includes('already merged'), 'the merged one is not');
  // But it is still in the account's history, on the page that is about history.
  assert.ok((await get(w, 'acme', '/app/runs')).includes('already merged'));
});

test('waiting: the card holds one scroller, renders every row it was given, and says how many there really are', async () => {
  const w = world();
  await install(w, 'acme', 7, { 100: 'acme/api' });
  for (let i = 1; i <= 12; i += 1) {
    await seedRun(w, { installationId: 7, repoId: 100, issue: i, title: `open pr ${i}`, end: 'pr' });
  }

  const snap = await w.data.snapshot('acme', false);
  assert.ok(snap.waiting.length < snap.waitingTotal, 'the store bounds the list well below the real total');

  const html = await get(w, 'acme', '/app');
  const card = html.slice(html.indexOf('Waiting on your review'), html.indexOf('Live activity'));
  // The card is capped in height and the rows scroll inside it. That is only
  // honest while every row handed over is rendered: trimming rows to make the
  // card fit would drop pull requests the snapshot already paid to fetch.
  assert.equal((card.match(/class="waitrow"/g) ?? []).length, snap.waiting.length,
    'every row the snapshot carries is in the page');
  assert.equal((card.match(/<div class="waitlist">/g) ?? []).length, 1, 'the rows share one scroller');

  // The header reports the aggregate, so it reads as how many are waiting
  // rather than how many happen to fit, and the way out to the rest of them
  // sits beside it rather than inside the scroller.
  const header = card.slice(0, card.indexOf('<div class="waitlist">'));
  assert.ok(header.includes(`>${snap.waitingTotal}<`), 'the header carries the true open count');
  assert.ok(header.includes('/app/runs'), 'and the way out to the full list');
  // The note is the last thing in the card, below the scroller, so it cannot
  // scroll away with the rows.
  assert.ok(card.indexOf('cardnote') > card.indexOf('<div class="waitlist">'));
});

test('waiting: an empty card does not claim a count', async () => {
  const w = world();
  await install(w, 'acme', 7, { 100: 'acme/api' });
  const html = await get(w, 'acme', '/app');
  const card = html.slice(html.indexOf('Waiting on your review'), html.indexOf('Live activity'));
  assert.ok(card.includes('Nothing waiting on you'));
  assert.ok(!/Waiting on your review <span/.test(card), 'no bare zero beside the title');
});
