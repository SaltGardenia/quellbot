import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canTransition, assertTransition, nextStates } from '../src/domain/state-machine.ts';
import { detectSlugTrigger } from '../src/domain/slug.ts';
import { matchGlob, matchAny } from '../src/domain/glob.ts';
import { applyDebit, exceedsWorstCase } from '../src/domain/budget.ts';
import { isTerminal, TERMINAL_STATUSES } from '../src/domain/types.ts';
import { InvalidTransitionError } from '../src/shared/errors.ts';

test('state machine: legal forward transitions', () => {
  assert.ok(canTransition('queued', 'preparing'));
  assert.ok(canTransition('running', 'policy_check'));
  assert.ok(canTransition('policy_check', 'publishing'));
  assert.ok(canTransition('publishing', 'pr_opened'));
});

test('state machine: illegal transitions rejected', () => {
  assert.ok(!canTransition('queued', 'pr_opened'));
  assert.ok(!canTransition('running', 'publishing'));
  assert.throws(() => assertTransition('pr_opened', 'running'), InvalidTransitionError);
});

test('state machine: every terminal state is a sink', () => {
  for (const s of TERMINAL_STATUSES) {
    assert.ok(isTerminal(s));
    assert.equal(nextStates(s).length, 0, `${s} should have no outgoing transitions`);
  }
});

test('slug: title prefix match (case-insensitive, trimmed)', () => {
  assert.deepEqual(detectSlugTrigger('fix: crash on empty input', null, ['fix:']), { slug: 'fix:', where: 'title' });
  assert.deepEqual(detectSlugTrigger('  FIX: yelling', null, ['fix:']), { slug: 'fix:', where: 'title' });
});

test('slug: body line-start match, but not mid-sentence', () => {
  assert.deepEqual(detectSlugTrigger('A bug', 'context\nfix: do the thing', ['fix:']), { slug: 'fix:', where: 'body' });
  assert.equal(detectSlugTrigger('A bug', 'we should not fix: anything yet', ['fix:']), null);
});

test('slug: disabled when slug list empty', () => {
  assert.equal(detectSlugTrigger('fix: x', 'fix: y', []), null);
});

test('glob: ** crosses slashes, * does not', () => {
  assert.ok(matchGlob('.github/workflows/**', '.github/workflows/ci.yml'));
  assert.ok(matchGlob('.github/workflows/**', '.github/workflows/nested/deep.yml'));
  assert.ok(matchGlob('src/**', 'src/a/b/c.ts'));
  assert.ok(matchGlob('src/*.ts', 'src/index.ts'));
  assert.ok(!matchGlob('src/*.ts', 'src/a/index.ts'));
  assert.ok(matchAny(['docs/**', 'src/**'], 'src/x.ts'));
});

test('budget: debit respects ceiling and revocation', () => {
  assert.deepEqual(applyDebit({ budgetCents: 100, spentCents: 90, revoked: false }, 10), { ok: true, spentCents: 100 });
  assert.deepEqual(applyDebit({ budgetCents: 100, spentCents: 90, revoked: false }, 11), { ok: false, reason: 'budget' });
  assert.deepEqual(applyDebit({ budgetCents: 100, spentCents: 0, revoked: true }, 1), { ok: false, reason: 'revoked' });
});

test('budget: two parallel debits cannot both fit', () => {
  // Simulate the reference semantics the atomic UPDATE must match.
  let state = { budgetCents: 100, spentCents: 80, revoked: false };
  const first = applyDebit(state, 15);
  assert.ok(first.ok);
  state = { ...state, spentCents: first.spentCents };
  const second = applyDebit(state, 15);
  assert.deepEqual(second, { ok: false, reason: 'budget' });
});

test('budget: worst-case pre-check blocks oversized single request', () => {
  assert.ok(exceedsWorstCase({ budgetCents: 100, spentCents: 90, revoked: false }, 100)); // remaining 10, worst 100
  assert.ok(!exceedsWorstCase({ budgetCents: 100, spentCents: 0, revoked: false }, 150)); // remaining 100, worst 150 <= 200
});
