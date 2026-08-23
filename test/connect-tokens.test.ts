import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConnectTokenStore } from '../src/server/connect-tokens.ts';

test('connect code: a code links the machine that runs it to the right account', () => {
  const s = new ConnectTokenStore();
  const { code } = s.create('Acme');
  assert.equal(s.resolve(code), 'acme');
  assert.equal(s.resolve(code.toLowerCase()), 'acme'); // retyped in any case
});

test('connect code: a code nobody issued never links anything', () => {
  const s = new ConnectTokenStore();
  s.create('acme');
  assert.equal(s.resolve('ZZZZ-ZZZZ'), null);
});

test('connect code: one command can connect codex, claude and fly, then stops', () => {
  const s = new ConnectTokenStore();
  const { code } = s.create('acme');
  s.markUsed(code);
  assert.equal(s.resolve(code), 'acme', 'still good for the rest of the run');
  s.markUsed(code);
  s.markUsed(code);
  assert.equal(s.resolve(code), null, 'and cannot be replayed afterwards');
});

test('connect code: a code left lying around stops working', () => {
  let now = 1_000_000;
  const s = new ConnectTokenStore(() => now);
  const { code, expiresInSec } = s.create('acme');
  now += (expiresInSec - 60) * 1000;
  assert.equal(s.resolve(code), 'acme');
  now += 120_000;
  assert.equal(s.resolve(code), null);
});

test('connect code: asking for a new one retires the old', () => {
  const s = new ConnectTokenStore();
  const first = s.create('acme').code;
  const second = s.create('acme').code;
  assert.equal(s.resolve(first), null);
  assert.equal(s.resolve(second), 'acme');
});
