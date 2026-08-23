import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CodexWritebackSlots } from '../src/server/codex-writeback.ts';

test('writeback: a slot resolves with its account and CAS expectation', () => {
  const s = new CodexWritebackSlots();
  const { id, token } = s.create('Acme', 'chain-v1', 60_000);
  const got = s.resolve(id, token);
  assert.equal(got?.account, 'acme'); // account key is lowercased
  assert.equal(got?.startedFrom, 'chain-v1');
});

test('writeback: a wrong token or unknown id resolves to nothing', () => {
  const s = new CodexWritebackSlots();
  const { id, token } = s.create('acme', 'chain-v1', 60_000);
  assert.equal(s.resolve(id, 'wrong'), null);
  assert.equal(s.resolve('nope', token), null);
  assert.equal(s.size, 1); // a bad guess must not burn the slot
});

test('writeback: a slot is single-use', () => {
  const s = new CodexWritebackSlots();
  const { id, token } = s.create('acme', 'chain-v1', 60_000);
  s.consume(id);
  assert.equal(s.resolve(id, token), null);
  assert.equal(s.size, 0);
});

test('writeback: a slot expires with its run', () => {
  let now = 1_000_000;
  const s = new CodexWritebackSlots(() => now);
  const { id, token } = s.create('acme', 'chain-v1', 60_000);
  now += 59_000;
  assert.ok(s.resolve(id, token));
  now += 2_000;
  assert.equal(s.resolve(id, token), null);
  assert.equal(s.size, 0);
});

test('writeback: each run gets an independent slot (no cross-account write)', () => {
  const s = new CodexWritebackSlots();
  const a = s.create('acme', 'chain-a', 60_000);
  const b = s.create('other', 'chain-b', 60_000);
  // A token from one slot must never unlock the other.
  assert.equal(s.resolve(a.id, b.token), null);
  assert.equal(s.resolve(b.id, a.token), null);
  assert.equal(s.resolve(a.id, a.token)?.account, 'acme');
  assert.equal(s.resolve(b.id, b.token)?.account, 'other');
});
