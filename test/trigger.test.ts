import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateTrigger, type TriggerInput, type TriggerDeps } from '../src/orchestrator/trigger.ts';
import { MemoryRunStore } from '../src/adapters/memory/store.ts';
import { FixedClock, FakeGitHub, StaticCredential } from './helpers.ts';
import type { IssueContext } from '../src/ports/index.ts';

const CLOCK = () => new FixedClock(new Date('2026-08-17T12:00:00Z'));

function baseInput(over: Partial<TriggerInput> = {}): TriggerInput {
  return {
    deliveryGuid: 'd1',
    installationId: 1n,
    repoId: 100n,
    repoDefaultBranch: 'main',
    installationActive: true,
    repoActive: true,
    issueNumber: 7,
    actorId: 9n,
    actorLogin: 'maintainer',
    source: 'label',
    monthlyCapCents: 2000,
    perRunCapCents: 100,
    maxConcurrency: 1,
    ...over,
  };
}

const OPEN_ISSUE: IssueContext = {
  number: 7,
  title: 'Bug',
  body: null,
  authorLogin: 'reporter',
  state: 'open',
  isPullRequest: false,
};

function deps(github: FakeGitHub, credConfigured = true): TriggerDeps & { store: MemoryRunStore } {
  const clock = CLOCK();
  return { store: new MemoryRunStore(clock), github, credential: new StaticCredential(credConfigured), clock };
}

test('trigger: write-permission maintainer is accepted', async () => {
  const gh = new FakeGitHub({ permissions: { maintainer: 'write' }, issue: OPEN_ISSUE, rawConfig: null });
  const d = deps(gh);
  const out = await evaluateTrigger(baseInput(), d);
  assert.equal(out.verdict, 'accepted');
  assert.ok(out.accepted);
  assert.equal(out.accepted!.model, 'claude-opus-5-5', 'the built-in default');
  assert.equal(out.accepted!.budgetCents, 100);
});

test('trigger: with no model from the caller, run.modelTier picks it, and a caller model wins', async () => {
  const opus = new FakeGitHub({
    permissions: { maintainer: 'write' },
    issue: OPEN_ISSUE,
    rawConfig: { version: 1, run: { modelTier: 'opus' } },
  });
  assert.equal((await evaluateTrigger(baseInput(), deps(opus))).accepted!.model, 'claude-opus-5-5');
  const sonnet = new FakeGitHub({ permissions: { maintainer: 'write' }, issue: OPEN_ISSUE, rawConfig: null });
  assert.equal((await evaluateTrigger(baseInput({ defaultModelTier: 'sonnet' }), deps(sonnet))).accepted!.model, 'claude-sonnet-5-5');
  const resolved = new FakeGitHub({
    permissions: { maintainer: 'write' },
    issue: OPEN_ISSUE,
    rawConfig: { version: 1, run: { modelTier: 'opus' } },
  });
  assert.equal((await evaluateTrigger(baseInput({ model: 'claude-picked' }), deps(resolved))).accepted!.model, 'claude-picked');
});

test('trigger: read-only actor refused + counter', async () => {
  const gh = new FakeGitHub({ permissions: { drive_by: 'read' }, issue: OPEN_ISSUE });
  const d = deps(gh);
  const out = await evaluateTrigger(baseInput({ actorLogin: 'drive_by' }), d);
  assert.equal(out.verdict, 'refused_permission');
  assert.ok(out.comment?.includes('write access'));
  assert.equal(d.store.counters.get('unauthorized_triggers'), 1);
});

test('trigger: closed issue refused_state', async () => {
  const gh = new FakeGitHub({ permissions: { maintainer: 'write' }, issue: { ...OPEN_ISSUE, state: 'closed' } });
  const out = await evaluateTrigger(baseInput(), deps(gh));
  assert.equal(out.verdict, 'refused_state');
});

test('trigger: pull request refused_state', async () => {
  const gh = new FakeGitHub({ permissions: { maintainer: 'write' }, issue: { ...OPEN_ISSUE, isPullRequest: true } });
  const out = await evaluateTrigger(baseInput(), deps(gh));
  assert.equal(out.verdict, 'refused_state');
});

test('trigger: invalid config refused_config (fail safe)', async () => {
  const gh = new FakeGitHub({ permissions: { maintainer: 'write' }, issue: OPEN_ISSUE, rawConfig: { version: 2 } });
  const out = await evaluateTrigger(baseInput(), deps(gh));
  assert.equal(out.verdict, 'refused_config');
  assert.ok(out.comment?.includes('version'));
});

test('trigger: no credential configured refused_credential', async () => {
  const gh = new FakeGitHub({ permissions: { maintainer: 'write' }, issue: OPEN_ISSUE });
  const out = await evaluateTrigger(baseInput(), deps(gh, false));
  assert.equal(out.verdict, 'refused_credential');
});

test('trigger: monthly cap reached refused_budget', async () => {
  const gh = new FakeGitHub({ permissions: { maintainer: 'write' }, issue: OPEN_ISSUE });
  const d = deps(gh);
  // Seed a finished run this month that hits the cap.
  const created = await d.store.insertRunIfNoActive({
    installationId: 1n,
    repoId: 100n,
    issueNumber: 999,
    triggerEventId: 't',
    baseBranch: 'main',
    model: 'claude-sonnet-5',
    budgetCents: 2000,
    timeoutS: 900,
  });
  assert.equal(created.kind, 'created');
  if (created.kind === 'created') {
    await d.store.transitionRun(created.run.id, 'preparing');
    await d.store.addCost(created.run.id, 2000);
    await d.store.transitionRun(created.run.id, 'refused'); // terminal -> counts toward spend
  }
  const out = await evaluateTrigger(baseInput({ issueNumber: 7 }), d);
  assert.equal(out.verdict, 'refused_budget');
});

test('trigger: review/CI/reply spend counts toward the monthly cap (activitySpentCents)', async () => {
  const gh = new FakeGitHub({ permissions: { maintainer: 'write' }, issue: OPEN_ISSUE });
  const d = deps(gh);
  // No fix runs at all this month, but reviews/replies already spent the cap.
  const out = await evaluateTrigger(baseInput({ monthlyCapCents: 2000, activitySpentCents: 2000 }), d);
  assert.equal(out.verdict, 'refused_budget');
  // Under cap once activity spend is below it: accepted.
  const ok = await evaluateTrigger(baseInput({ deliveryGuid: 'd2', monthlyCapCents: 2000, activitySpentCents: 1999 }), d);
  assert.equal(ok.verdict, 'accepted');
});

test('trigger: second trigger while active is coalesced', async () => {
  const gh = new FakeGitHub({ permissions: { maintainer: 'write' }, issue: OPEN_ISSUE });
  const d = deps(gh);
  const first = await evaluateTrigger(baseInput({ deliveryGuid: 'a' }), d);
  assert.equal(first.verdict, 'accepted');
  const second = await evaluateTrigger(baseInput({ deliveryGuid: 'b' }), d);
  assert.equal(second.verdict, 'coalesced');
});

test('trigger: a slug by an author without write access is refused, whatever the repo config says', async () => {
  const authorIssue: IssueContext = { ...OPEN_ISSUE, authorLogin: 'reporter' };
  const gh = new FakeGitHub({ permissions: { reporter: 'read' }, issue: authorIssue, rawConfig: null });
  const off = await evaluateTrigger(baseInput({ source: 'slug_pattern', actorLogin: 'reporter' }), deps(gh));
  assert.equal(off.verdict, 'refused_permission');

  // The retired opt-in no longer opens a way around the permission check.
  const ghOptIn = new FakeGitHub({
    permissions: { reporter: 'read' },
    issue: authorIssue,
    rawConfig: { version: 1, trigger: { allowAuthorTrigger: true } },
  });
  const on = await evaluateTrigger(baseInput({ source: 'slug_pattern', actorLogin: 'reporter' }), deps(ghOptIn));
  assert.equal(on.verdict, 'refused_permission');
});
