import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CodexWritebackSlots } from '../src/server/codex-writeback.ts';

test('writeback: a slot hands back the account and the chain the run started from', () => {
  const s = new CodexWritebackSlots();
  const { id, token } = s.create('Acme', 'chain-v1');
  const got = s.resolve(id, token);
  assert.equal(got?.account, 'acme');
  assert.equal(got?.startedFrom, 'chain-v1');
});

test('writeback: the wrong token does not open a slot', () => {
  const s = new CodexWritebackSlots();
  const { id, token } = s.create('acme', 'chain-v1');
  assert.equal(s.resolve(id, 'wrong'), null);
  assert.equal(s.resolve('nope', token), null);
  assert.ok(s.resolve(id, token), 'a bad attempt must not invalidate the real slot');
});

test('writeback: a slot works once, so a rotation cannot be replayed', () => {
  const s = new CodexWritebackSlots();
  const { id, token } = s.create('acme', 'chain-v1');
  s.consume(id, token);
  assert.equal(s.resolve(id, token), null);
});

test('writeback: a slot stops working once its run could no longer be alive', () => {
  let now = 1_000_000;
  const s = new CodexWritebackSlots(60_000, () => now);
  const { id, token } = s.create('acme', 'chain-v1');
  now += 59_000;
  assert.ok(s.resolve(id, token));
  now += 2_000;
  assert.equal(s.resolve(id, token), null);
});

test('writeback: one run cannot write to another run or account', () => {
  const s = new CodexWritebackSlots();
  const a = s.create('acme', 'chain-a');
  const b = s.create('other', 'chain-b');
  assert.equal(s.resolve(a.id, b.token), null);
  assert.equal(s.resolve(b.id, a.token), null);
  assert.equal(s.resolve(a.id, a.token)?.account, 'acme');
  assert.equal(s.resolve(b.id, b.token)?.account, 'other');
});
