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

test('config: verify commands are read, at most five of each and 500 characters apiece', () => {
  const r = validateConfig({ version: 1, verify: { setupCommands: ['npm ci'], testCommands: ['npm test', 'npm run lint'] } });
  assert.ok(r.ok);
  assert.deepEqual(r.config.verify, { setupCommands: ['npm ci'], testCommands: ['npm test', 'npm run lint'] });
  assert.ok(validateConfig({ version: 1, verify: { testCommands: ['x'.repeat(500)] } }).ok);
  const long = validateConfig({ version: 1, verify: { testCommands: ['x'.repeat(501)] } });
  assert.ok(!long.ok);
  assert.equal(long.error.path, 'verify.testCommands');
  const many = validateConfig({ version: 1, verify: { setupCommands: ['a', 'b', 'c', 'd', 'e', 'f'] } });
  assert.ok(!many.ok);
  assert.equal(many.error.path, 'verify.setupCommands');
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
  assert.equal('trigger' in r.config, false);
});

test('config: the keys that duplicated console settings are retired: ignored with a warning, whatever their value', () => {
  // What starts work, and whether a plan waits for /build, is the console's
  // decision; these keys never reached it. A value that would once have failed
  // (an empty slug list, a string for a boolean) no longer takes the file down.
  const r = validateConfig({
    version: 1,
    trigger: { slugs: [], slugTriggerEnabled: false, strictLabelCheck: 'yes' },
    issues: { autoBuild: false },
    run: { strictBranches: true, timeoutMinutes: 20 },
  });
  assert.ok(r.ok);
  assert.equal(r.config.run.timeoutMinutes, 20, 'the rest of the config still applies');
  assert.deepEqual(r.warnings.map((w) => w.path).sort(), [
    'issues.autoBuild',
    'run.strictBranches',
    'trigger.slugTriggerEnabled',
    'trigger.slugs',
    'trigger.strictLabelCheck',
  ]);
  for (const w of r.warnings) assert.match(w.message, /^no longer does anything and is ignored: .+ Remove this key/);
  assert.match(r.warnings.find((w) => w.path === 'issues.autoBuild')!.message, /Triggers in the console/);
});

test('config: no warning names a command that does not exist', () => {
  const r = validateConfig({ version: 1, trigger: { label: 'fix-me', command: '/fix', removeLabelOnPr: true } });
  assert.ok(r.ok);
  for (const w of r.warnings) assert.doesNotMatch(w.message, /\/plan\b/);
});

test('config: the issues block parses, and leaves labelling to the console unless it says', () => {
  const d = validateConfig({ version: 1 });
  assert.ok(d.ok);
  assert.equal(d.config.issues.labeling.enabled, null, 'not set: the console switch decides');

  const r = validateConfig({ version: 1, issues: { labeling: { enabled: false, instructions: 'prefer bug' } } });
  assert.ok(r.ok);
  assert.equal(r.config.issues.labeling.enabled, false);
  assert.equal(r.config.issues.labeling.instructions, 'prefer bug');

  const bad = validateConfig({ version: 1, issues: { labeling: { enabled: 'yes' } } });
  assert.ok(!bad.ok);
  assert.equal(bad.error.path, 'issues.labeling.enabled');
});

test('config: run.modelTier is unset by default and accepts only a Claude size', () => {
  const d = validateConfig({ version: 1 });
  assert.ok(d.ok);
  assert.equal(d.config.run.modelTier, null, 'not set: the console model applies');
  const opus = validateConfig({ version: 1, run: { modelTier: 'opus' } });
  assert.ok(opus.ok);
  assert.equal(opus.config.run.modelTier, 'opus');
  const bad = validateConfig({ version: 1, run: { modelTier: 'huge' } });
  assert.ok(!bad.ok);
  assert.equal(bad.error.path, 'run.modelTier');
});

test('config: comments.verbosity accepts quiet, normal and detailed', () => {
  const r = validateConfig({ version: 1, comments: { verbosity: 'quiet' } });
  assert.ok(r.ok);
  assert.equal(r.config.comments.verbosity, 'quiet');
  const bad = validateConfig({ version: 1, comments: { verbosity: 'loud' } });
  assert.ok(!bad.ok);
  assert.equal(bad.error.path, 'comments.verbosity');
});

test('config: comments.style is plain by default and accepts plain or natural', () => {
  assert.equal(DEFAULT_CONFIG.comments.style, 'plain');
  const r = validateConfig({ version: 1, comments: { style: 'natural' } });
  assert.ok(r.ok);
  assert.equal(r.config.comments.style, 'natural');
  assert.equal(r.config.comments.verbosity, 'normal', 'setting the style leaves the verbosity alone');
  const bad = validateConfig({ version: 1, comments: { style: 'fancy' } });
  assert.ok(!bad.ok);
  assert.equal(bad.error.path, 'comments.style');
  assert.match(bad.error.message, /'plain' or 'natural'/);
});

test('resolve: path limits clamped down to hard caps', () => {
  const r = resolveConfig({ version: 1, paths: { maxChangedFiles: 40, maxChangedLines: 3000 } });
  assert.ok(r.ok);
  assert.ok(r.config.paths.maxChangedFiles <= HARD_CAPS.maxChangedFiles);
});

test('resolve: absent config gives defaults', () => {
  const r = resolveConfig(null);
  assert.ok(r.ok);
  assert.deepEqual(r.config, DEFAULT_CONFIG);
});

test('deploymentDefaults: env parsed and clamped', () => {
  const d = deploymentDefaults({ DEFAULT_PER_RUN_CAP_CENTS: '99999', DEFAULT_MAX_CONCURRENCY: '2' } as NodeJS.ProcessEnv);
  assert.equal(d.perRunCapCents, HARD_CAPS.perRunCapCents); // clamped
  assert.equal(d.maxConcurrency, 2);
  assert.equal(d.monthlyCapCents, 2000); // default
});
