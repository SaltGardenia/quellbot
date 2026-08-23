import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCodexEnv } from '../src/shared/codex-cli.ts';
import { laneRunner, laneCredentialKinds, laneEfforts, credKindForLane, isLane, computePlacement } from '../src/shared/lane.ts';
import { codexTimeoutMs, codexDisableFlags, CODEX_DISABLED_FEATURES } from '../src/shared/codex-cli.ts';
import { readFileSync } from 'node:fs';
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

test('invariant 8: a missing runner turns the feature off, it never falls back to the control plane', () => {
  // Relocated: the runner is the only place compute may happen.
  assert.equal(computePlacement(true, true), 'runner');
  assert.equal(computePlacement(false, true), 'off');
  // Not relocated (local dev): in-process is the deliberate opt-in.
  assert.equal(computePlacement(false, false), 'in-process');
  assert.equal(computePlacement(true, false), 'runner');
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

test('codex: the sandbox lane disables exactly what the control plane does', () => {
  // The feature lockdown is what keeps a headless run from waiting on a human
  // that is not there. It exists in two places (this module and the sandbox
  // entrypoint), so drift would silently leave one lane able to hang.
  const entrypoint = readFileSync(new URL('../sandbox/entrypoint.sh', import.meta.url), 'utf8');
  const missing = CODEX_DISABLED_FEATURES.filter((f) => !entrypoint.includes(f));
  assert.deepEqual(missing, [], 'sandbox entrypoint is missing feature disables');
});

test('codex: the disable flags are well formed for the CLI', () => {
  const flags = codexDisableFlags();
  // Repeatable --disable <name> pairs, one per feature.
  assert.equal(flags.length, CODEX_DISABLED_FEATURES.length * 2);
  assert.ok(flags.filter((f) => f === '--disable').length === CODEX_DISABLED_FEATURES.length);
  // The elicitation surfaces are the ones that actually caused the hang.
  for (const f of ['auth_elicitation', 'tool_call_mcp_elicitation', 'guardian_approval']) {
    assert.ok(flags.includes(f), `${f} must stay disabled`);
  }
});
