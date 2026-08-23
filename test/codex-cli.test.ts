import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCodexEnv } from '../src/shared/codex-cli.ts';
import { laneRunner, laneCredentialKinds, laneEfforts, credKindForLane, isLane } from '../src/shared/lane.ts';
import { codexTimeoutMs } from '../src/shared/codex-cli.ts';
import { runClaude } from '../src/shared/claude-cli.ts';
import { runCodex } from '../src/shared/codex-cli.ts';

test('buildCodexEnv: isolates auth to a private CODEX_HOME and scrubs stray OpenAI vars', () => {
  const dirty = { OPENAI_API_KEY: 'sk-platform-leak', OPENAI_BASE_URL: 'https://evil', PATH: '/usr/bin' } as NodeJS.ProcessEnv;
  const env = buildCodexEnv('/tmp/qb-codex-xyz', dirty);
  assert.equal(env['OPENAI_API_KEY'], undefined); // a stray platform key can never win
  assert.equal(env['OPENAI_BASE_URL'], undefined);
  assert.equal(env['CODEX_HOME'], '/tmp/qb-codex-xyz'); // auth + state live only here
  assert.equal(env['CI'], '1');
  assert.equal(env['PATH'], '/usr/bin'); // safe system vars are preserved
});

test('buildCodexEnv: control-plane secrets never reach the codex subprocess', () => {
  const base = { DATABASE_URL: 'postgres://x', SECRET_KEY: 's', FLY_API_TOKEN: 'fm2_x', PATH: '/usr/bin' } as NodeJS.ProcessEnv;
  const env = buildCodexEnv('/tmp/qb-codex-xyz', base);
  assert.equal(env['DATABASE_URL'], undefined);
  assert.equal(env['SECRET_KEY'], undefined);
  assert.equal(env['FLY_API_TOKEN'], undefined);
  assert.equal(env['PATH'], '/usr/bin');
});

test('lane: the two lanes map to the two runners and share one call shape', () => {
  assert.equal(laneRunner('claude'), runClaude);
  assert.equal(laneRunner('codex'), runCodex);
  assert.ok(isLane('claude') && isLane('codex') && !isLane('gpt'));
});

test('lane: credential kinds and effort options differ by lane', () => {
  assert.ok(credKindForLane('codex', 'openai_api_key'));
  assert.ok(!credKindForLane('codex', 'claude_oauth_token'));
  assert.ok(credKindForLane('claude', 'anthropic_api_key'));
  assert.deepEqual(laneEfforts('codex'), ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
  assert.deepEqual(laneEfforts('claude'), []); // claude has no effort knob
  assert.ok(laneCredentialKinds('codex').length === 2);
});

test('codex: the time budget follows the effort, so thorough runs are not cut off', () => {
  // Quick tiers stay bounded; the tiers you pick to think longer are not capped
  // by effort, only by the hang backstop.
  assert.ok(codexTimeoutMs('low') < codexTimeoutMs('medium'));
  assert.ok(codexTimeoutMs('medium') < codexTimeoutMs('high'));
  assert.equal(codexTimeoutMs('high'), codexTimeoutMs('ultra'));
  // An unknown or absent effort must not produce a tiny budget.
  assert.ok(codexTimeoutMs(undefined) >= codexTimeoutMs('medium'));
});
