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

test('config: a retired trigger key is ignored with a warning, never fatal', () => {
  // Hard-failing here would take the repo's WHOLE config down (budgets, path
  // policy, review settings) over a key that no longer does anything, on an
  // upgrade the maintainer did not ask for.
  const r = validateConfig({ version: 1, trigger: { label: 'fix-me', command: '/fix' }, run: { budgetCents: 250 } });
  assert.ok(r.ok);
  assert.equal(r.config.run.budgetCents, 250, 'the rest of the config still applies');
  assert.deepEqual(r.warnings.map((w) => w.path).sort(), ['trigger.command', 'trigger.label']);
});

test('config: allowAuthorTrigger is retired: ignored with a warning, and it grants nothing', () => {
  const r = validateConfig({ version: 1, trigger: { allowAuthorTrigger: true }, run: { budgetCents: 250 } });
  assert.ok(r.ok);
  assert.equal(r.config.run.budgetCents, 250, 'the rest of the config still applies');
  assert.deepEqual(
    r.warnings.map((w) => w.path),
    ['trigger.allowAuthorTrigger'],
  );
  assert.match(r.warnings[0]!.message, /only people with write access can start a run/);
  assert.equal('allowAuthorTrigger' in r.config.trigger, false);
});

test('config: custom slugs accepted; an empty list is rejected as ambiguous', () => {
  const r = validateConfig({ version: 1, trigger: { slugs: ['bug:', 'fix:'] } });
  assert.ok(r.ok);
  assert.deepEqual(r.config.trigger.slugs, ['bug:', 'fix:']);
  assert.equal(r.warnings.length, 0);

  // An empty list would silently disable auto-triggering while looking
  // configured; slugTriggerEnabled: false is how you say that on purpose.
  const empty = validateConfig({ version: 1, trigger: { slugs: [] } });
  assert.ok(!empty.ok);
  assert.equal(empty.error.path, 'trigger.slugs');
  const off = validateConfig({ version: 1, trigger: { slugTriggerEnabled: false } });
  assert.ok(off.ok);
  assert.equal(off.config.trigger.slugTriggerEnabled, false);
});

test('config: too many slugs rejected', () => {
  const r = validateConfig({ version: 1, trigger: { slugs: Array.from({ length: 11 }, (_, i) => `s${i}:`) } });
  assert.ok(!r.ok);
});

test('config: the issues block parses, and defaults to auto-build with labelling on', () => {
  const d = validateConfig({ version: 1 });
  assert.ok(d.ok);
  assert.equal(d.config.issues.autoBuild, true, 'the pull request is the approval by default');
  assert.equal(d.config.issues.labeling.enabled, true);

  const r = validateConfig({ version: 1, issues: { autoBuild: false, labeling: { enabled: false, instructions: 'prefer bug' } } });
  assert.ok(r.ok);
  assert.equal(r.config.issues.autoBuild, false);
  assert.equal(r.config.issues.labeling.enabled, false);
  assert.equal(r.config.issues.labeling.instructions, 'prefer bug');

  const bad = validateConfig({ version: 1, issues: { autoBuild: 'yes' } });
  assert.ok(!bad.ok);
  assert.equal(bad.error.path, 'issues.autoBuild');
});

test('resolve: path limits clamped down to hard caps', () => {
  const r = resolveConfig({ version: 1, paths: { maxChangedFiles: 40, maxChangedLines: 3000 } });
  assert.ok(r.ok);
  assert.ok(r.config.paths.maxChangedFiles <= HARD_CAPS.maxChangedFiles);
});

test('resolve: absent config gives defaults', () => {
  const r = resolveConfig(null);
  assert.ok(r.ok);
  assert.deepEqual(r.config.trigger.slugs, ['quell:', 'build:', 'fix:']);
});

test('deploymentDefaults: env parsed and clamped', () => {
  const d = deploymentDefaults({ DEFAULT_PER_RUN_CAP_CENTS: '99999', DEFAULT_MAX_CONCURRENCY: '2' } as NodeJS.ProcessEnv);
  assert.equal(d.perRunCapCents, HARD_CAPS.perRunCapCents); // clamped
  assert.equal(d.maxConcurrency, 2);
  assert.equal(d.monthlyCapCents, 2000); // default
});
