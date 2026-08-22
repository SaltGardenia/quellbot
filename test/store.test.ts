import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryActivityStore } from '../src/adapters/memory/store.ts';
import { monthRangeUtc } from '../src/adapters/postgres/stores.ts';
import { FixedClock } from './helpers.ts';
import type { ActivityKind } from '../src/ports/index.ts';

function act(account: string, cents: number, kind: ActivityKind = 'review') {
  return { account, repo: 'acme/api', kind, ref: '1', costCents: cents, model: 'claude-sonnet-5', note: 'n' };
}

test('activity monthlySpend: un-truncated sum over the whole month (no recent-N window)', async () => {
  const clock = new FixedClock(new Date('2026-08-01T00:00:00Z'));
  const store = new MemoryActivityStore(clock);
  // Far more than any list() page size, to prove the aggregate is not windowed.
  for (let i = 0; i < 250; i++) await store.record(act('acme', 1));
  assert.equal(await store.monthlySpend('acme', '2026-08'), 250);
  // list() truncates at its limit; monthlySpend must not.
  assert.equal((await store.list('acme', 100)).length, 100);
});

test('monthRangeUtc: half-open UTC range with correct year rollover', () => {
  assert.deepEqual(monthRangeUtc('2026-08'), {
    start: '2026-08-01T00:00:00.000Z',
    end: '2026-09-01T00:00:00.000Z',
  });
  // December rolls into next January, not month 13.
  assert.deepEqual(monthRangeUtc('2026-12'), {
    start: '2026-12-01T00:00:00.000Z',
    end: '2027-01-01T00:00:00.000Z',
  });
  // Malformed keys fail legibly instead of a RangeError or a 1926 legacy year.
  assert.throws(() => monthRangeUtc('2026'), /YYYY-MM/);
  assert.throws(() => monthRangeUtc('bogus'), /YYYY-MM/);
  assert.throws(() => monthRangeUtc('2026-13'), /out of range/);
});

test('activity monthlySpend: scoped to the account and the calendar month', async () => {
  const clock = new FixedClock(new Date('2026-08-15T00:00:00Z'));
  const store = new MemoryActivityStore(clock);
  await store.record(act('acme', 500));
  await store.record(act('other', 900)); // different account, must not count
  clock.advance(40 * 24 * 60 * 60 * 1000); // into a later month
  await store.record(act('acme', 700)); // different month, must not count
  assert.equal(await store.monthlySpend('acme', '2026-08'), 500);
  assert.equal(await store.monthlySpend('ACME', '2026-08'), 500); // case-insensitive
  assert.equal(await store.monthlySpend('nobody', '2026-08'), 0);
});
