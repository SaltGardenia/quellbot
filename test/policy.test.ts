import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchAny } from '../src/domain/glob.ts';
import { runPolicyGate, HARD_DENY, isPublishableBranch, type FileChange, type PolicyLimits } from '../src/domain/policy.ts';
import { fakeOpenAiKeys } from './helpers.ts';

const LIMITS: PolicyLimits = {
  maxChangedFiles: 40,
  maxChangedLines: 3000,
  maxBinaryBytes: 200 * 1024,
  allowPaths: [],
  denyPaths: [],
};

function change(path: string, over: Partial<FileChange> = {}): FileChange {
  return {
    path,
    additions: 1,
    deletions: 0,
    addedLines: ['ok'],
    isBinary: false,
    newSize: 10,
    isSymlink: false,
    isSubmodule: false,
    ...over,
  };
}

test('policy: clean diff passes', () => {
  const verdict = runPolicyGate([change('src/index.ts'), change('src/util.ts')], LIMITS);
  assert.deepEqual(verdict, { pass: true });
});

test('policy: workflow edits are hard-denied and NOT configurable', () => {
  const permissive: PolicyLimits = { ...LIMITS, allowPaths: ['.github/workflows/**', '**'] };
  const verdict = runPolicyGate([change('.github/workflows/ci.yml')], permissive);
  assert.ok(!verdict.pass);
  assert.ok(verdict.reasons.some((r) => r.rule === 'protected_path'));
});

test('policy: HARD_DENY covers CODEOWNERS, FUNDING, gitmodules', () => {
  for (const p of ['CODEOWNERS', '.github/FUNDING.yml', '.gitmodules']) {
    assert.ok(matchAny(HARD_DENY, p), p);
    assert.equal(runPolicyGate([change(p)], LIMITS).pass, false, p);
  }
});

test('policy: config deny list blocks a path', () => {
  const verdict = runPolicyGate([change('infra/secrets.tf')], { ...LIMITS, denyPaths: ['infra/**'] });
  assert.ok(!verdict.pass);
  assert.ok(verdict.reasons.some((r) => r.rule === 'denied_path'));
});

test('policy: allow list excludes everything else', () => {
  const verdict = runPolicyGate([change('src/a.ts'), change('docs/readme.md')], { ...LIMITS, allowPaths: ['src/**'] });
  assert.ok(!verdict.pass);
  assert.ok(verdict.reasons.some((r) => r.rule === 'outside_allowlist' && r.path === 'docs/readme.md'));
});

test('policy: symlink and submodule additions blocked', () => {
  const v1 = runPolicyGate([change('link', { isSymlink: true })], LIMITS);
  const v2 = runPolicyGate([change('vendor/lib', { isSubmodule: true })], LIMITS);
  assert.ok(!v1.pass && v1.reasons.some((r) => r.rule === 'symlink'));
  assert.ok(!v2.pass && v2.reasons.some((r) => r.rule === 'submodule'));
});

test('policy: size ceilings', () => {
  const many = Array.from({ length: 41 }, (_, i) => change(`src/f${i}.ts`));
  assert.ok(!runPolicyGate(many, LIMITS).pass);
  const big = runPolicyGate([change('img.png', { isBinary: true, newSize: 300 * 1024, addedLines: [] })], LIMITS);
  assert.ok(!big.pass && big.reasons.some((r) => r.rule === 'binary_size'));
});

test('policy: secret scan flags added lines (content never recorded)', () => {
  const leak = change('src/config.ts', { addedLines: ['const k = "sk-ant-oat01-ABCDEFGHIJKLMNOP"'] });
  const verdict = runPolicyGate([leak], LIMITS);
  assert.ok(!verdict.pass);
  const reason = verdict.reasons.find((r) => r.rule === 'secret_detected');
  assert.ok(reason);
  // the reason carries only path + line, never the secret itself
  assert.deepEqual(Object.keys(reason!).sort(), ['line', 'path', 'rule']);
});

test('secret scan refuses every Anthropic key type and allows text about them', () => {
  for (const type of ['oat01', 'api03', 'usr']) {
    const key = ['sk', 'ant', type, 'FAKE-not_a_real_key-'.repeat(3)].join('-'); // obviously fake
    const v = runPolicyGate([change('src/config.ts', { addedLines: ['ok', `const k = "${key}"`] })], LIMITS);
    assert.deepEqual(v, { pass: false, reasons: [{ rule: 'secret_detected', path: 'src/config.ts', line: 2 }] }, type);
  }
  const prose = change('docs/keys.md', { addedLines: ['Paste the sk-ant-usr-... value here.', 'It starts with sk-ant-api03-.'] });
  assert.deepEqual(runPolicyGate([prose], LIMITS), { pass: true });
});

test('policy: a gated fix is published only on a quellbot branch, never the default branch', () => {
  assert.equal(isPublishableBranch('quellbot/issue-7', 'main'), true);
  assert.equal(isPublishableBranch('main', 'main'), false);
  assert.equal(isPublishableBranch('master', 'main'), false, 'any branch outside quellbot/ is refused');
  assert.equal(isPublishableBranch('quellbot/issue-7', 'quellbot/issue-7'), false, 'even a default branch named like ours');
  assert.equal(isPublishableBranch('quellbot/../main', 'main'), false);
  assert.equal(isPublishableBranch('quellbot/', 'main'), false);
  assert.equal(isPublishableBranch('quellbot/a/b', 'main'), false);
});

test('policy: an added OpenAI key in any format is refused', () => {
  for (const [format, key] of Object.entries(fakeOpenAiKeys())) {
    const verdict = runPolicyGate([change('src/client.ts', { addedLines: [`const openai = new OpenAI({ apiKey: "${key}" })`] })], LIMITS);
    assert.ok(!verdict.pass && verdict.reasons.some((r) => r.rule === 'secret_detected'), format);
  }
});
