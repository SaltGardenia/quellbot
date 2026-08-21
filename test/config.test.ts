import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateConfig, DEFAULT_CONFIG } from '../src/config/schema.ts';
import { resolveConfig, deploymentDefaults, HARD_CAPS } from '../src/config/resolve.ts';

test('config: minimal { version: 1 } yields defaults', () => {
  const r = validateConfig({ version: 1 });
  assert.ok(r.ok);
  assert.deepEqual(r.config, DEFAULT_CONFIG);
});

test('config: wrong version rejected with path', () => {
  const r = validateConfig({ version: 2 });
  assert.ok(!r.ok);
  assert.equal(r.error.path, 'version');
});

test('config: review section parses instructions, profile, ignore', () => {
  const r = validateConfig({ version: 1, review: { instructions: 'be terse', profile: 'chill', ignore: ['*.lock', 'gen/**'] } });
  assert.ok(r.ok);
  assert.equal(r.config.review.instructions, 'be terse');
  assert.equal(r.config.review.profile, 'chill');
  assert.deepEqual(r.config.review.ignore, ['*.lock', 'gen/**']);
});

test('config: invalid review.profile rejected with path', () => {
  const r = validateConfig({ version: 1, review: { profile: 'spicy' } });
  assert.ok(!r.ok);
  assert.equal(r.error.path, 'review.profile');
});

test('config: review.verdicts defaults on and can be disabled', () => {
  const def = validateConfig({ version: 1 });
  assert.ok(def.ok);
  assert.equal(def.config.review.verdicts, true);
  const off = validateConfig({ version: 1, review: { verdicts: false } });
  assert.ok(off.ok);
  assert.equal(off.config.review.verdicts, false);
  const bad = validateConfig({ version: 1, review: { verdicts: 'yes' } });
  assert.ok(!bad.ok);
  assert.equal(bad.error.path, 'review.verdicts');
});

test('config: non-object root rejected', () => {
  assert.ok(!validateConfig(null).ok);
  assert.ok(!validateConfig([1, 2]).ok);
});

test('config: budget out of range rejected', () => {
  const r = validateConfig({ version: 1, run: { budgetCents: 9999 } });
  assert.ok(!r.ok);
  assert.equal(r.error.path, 'run.budgetCents');
});

test('config: bad command pattern rejected', () => {
  const r = validateConfig({ version: 1, trigger: { command: 'fix' } });
  assert.ok(!r.ok);
  assert.equal(r.error.path, 'trigger.command');
});

test('config: custom slugs and label accepted', () => {
  const r = validateConfig({ version: 1, trigger: { label: 'auto-fix', slugs: ['bug:', 'fix:'] } });
  assert.ok(r.ok);
  assert.equal(r.config.trigger.label, 'auto-fix');
  assert.deepEqual(r.config.trigger.slugs, ['bug:', 'fix:']);
});

test('config: too many slugs rejected', () => {
  const r = validateConfig({ version: 1, trigger: { slugs: ['a', 'b', 'c', 'd', 'e', 'f'] } });
  assert.ok(!r.ok);
});

test('resolve: path limits clamped down to hard caps', () => {
  const r = resolveConfig({ version: 1, paths: { maxChangedFiles: 40, maxChangedLines: 3000 } });
  assert.ok(r.ok);
  assert.ok(r.config.paths.maxChangedFiles <= HARD_CAPS.maxChangedFiles);
});

test('resolve: absent config gives defaults', () => {
  const r = resolveConfig(null);
  assert.ok(r.ok);
  assert.equal(r.config.trigger.label, 'fix-me');
});

test('deploymentDefaults: env parsed and clamped', () => {
  const d = deploymentDefaults({ DEFAULT_PER_RUN_CAP_CENTS: '99999', DEFAULT_MAX_CONCURRENCY: '2' } as NodeJS.ProcessEnv);
  assert.equal(d.perRunCapCents, HARD_CAPS.perRunCapCents); // clamped
  assert.equal(d.maxConcurrency, 2);
  assert.equal(d.monthlyCapCents, 2000); // default
});
