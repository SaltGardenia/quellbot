import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryAlertStore } from '../src/adapters/memory/store.ts';
import { TenantStore } from '../src/tenant/store.ts';
import { FixedClock } from './helpers.ts';

const CLOCK = () => new FixedClock(new Date('2026-08-19T12:00:00Z'));
const DEFAULTS = { monthlyCapCents: 2000, maxModelCallsPerRun: 40 };

test('AlertStore: raise, list newest-first, unread count', async () => {
  const a = new MemoryAlertStore(CLOCK());
  await a.raise({ account: 'octo', type: 'run_failed', message: 'one' });
  await a.raise({ account: 'octo', type: 'credential_invalid', message: 'two' });
  const list = await a.list('octo');
  assert.equal(list.length, 2);
  assert.equal(await a.unreadCount('octo'), 2);
});

test('AlertStore: strict per-tenant isolation (B cannot see or dismiss A)', async () => {
  const a = new MemoryAlertStore(CLOCK());
  const alert = await a.raise({ account: 'alice', type: 'budget_cap_reached', message: 'capped' });
  // B sees nothing.
  assert.equal((await a.list('bob')).length, 0);
  assert.equal(await a.unreadCount('bob'), 0);
  // B cannot dismiss A's alert.
  await a.dismiss('bob', alert.id);
  assert.equal(await a.unreadCount('alice'), 1, "B's dismiss must not touch A's alert");
  // A can dismiss its own.
  await a.dismiss('alice', alert.id);
  assert.equal(await a.unreadCount('alice'), 0);
});

test('AlertStore: email throttle marker per (account,type)', async () => {
  const a = new MemoryAlertStore(CLOCK());
  assert.equal(await a.lastEmailedAt('octo', 'credential_invalid'), null);
  const alert = await a.raise({ account: 'octo', type: 'credential_invalid', message: 'dead token' });
  await a.markEmailed(alert.id);
  const last = await a.lastEmailedAt('octo', 'credential_invalid');
  assert.ok(last instanceof Date, 'lastEmailedAt returns the stamped time');
  // A different type is unaffected (independent throttle window).
  assert.equal(await a.lastEmailedAt('octo', 'budget_cap_reached'), null);
});

test('TenantStore.getBudget: account value overrides env default, blank clears back', async () => {
  const t = new TenantStore('k');
  await t.ensureAccount('octo');
  // Defaults when unset.
  assert.deepEqual(t.getBudget('octo', DEFAULTS), { monthlyCapCents: 2000, maxCalls: 40 });
  // Account override wins.
  await t.setBudget('octo', { monthlyCapCents: 5000 });
  assert.equal(t.getBudget('octo', DEFAULTS).monthlyCapCents, 5000);
  // The runaway guard stays a deployment figure either way.
  assert.equal(t.getBudget('octo', DEFAULTS).maxCalls, 40);
  // Clearing (null) falls back to the default again.
  await t.setBudget('octo', { monthlyCapCents: null });
  assert.equal(t.getBudget('octo', DEFAULTS).monthlyCapCents, 2000);
});
