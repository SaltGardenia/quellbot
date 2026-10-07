import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderPrBody, renderProgressComment, type RunReport } from '../src/orchestrator/render.ts';
import { TERMINAL_STATUSES } from '../src/domain/types.ts';

const REPORT: RunReport = {
  outcome: 'fixed',
  summary: 'Guard against empty input in the parser.',
  rootCause: 'The tokenizer indexed position 0 of an empty string.',
  approach: 'Return early when the input is empty.',
  changedFiles: ['src/parser.ts'],
  verification: { attempted: true, commands: [{ command: 'npm test', exitCode: 0, summary: 'all pass' }] },
  confidence: 'high',
};

test('PR body: includes closing ref, sections, cost, disclosure', () => {
  const body = renderPrBody({
    issueNumber: 7,
    report: REPORT,
    costCents: 12,
    model: 'claude-sonnet-5',
    baseSha: 'abcdef1234567890',
    subscriptionCovered: false,
  });
  assert.ok(body.includes('Fixes #7'));
  assert.ok(body.includes('Root cause'));
  assert.ok(body.includes('`src/parser.ts`'));
  assert.ok(body.includes('npm test'));
  assert.ok(body.includes('$0.12'));
  assert.ok(body.toLowerCase().includes('automatically'));
});

test('PR body: subscription-covered cost wording', () => {
  const body = renderPrBody({
    issueNumber: 1,
    report: REPORT,
    costCents: 30,
    model: 'claude-sonnet-5',
    baseSha: 'a'.repeat(40),
    subscriptionCovered: true,
  });
  assert.ok(body.includes('subscription-covered'));
});

test('progress: every terminal state renders a clear, non-stale comment', () => {
  for (const status of TERMINAL_STATUSES) {
    const out = renderProgressComment({
      status,
      costCents: 5,
      ...(status === 'pr_opened' ? { prUrl: 'https://example/pr/1' } : {}),
      ...(status !== 'pr_opened' ? { failure: { reason: status, detail: `detail for ${status}` } } : {}),
    });
    assert.ok(out.length > 0);
    assert.ok(!out.includes('working on this'), `${status} must not render the in-progress checklist`);
    assert.ok(out.startsWith('### quellbot'), `${status} should have a heading`);
  }
});

test('progress: pr_opened links the PR', () => {
  const out = renderProgressComment({ status: 'pr_opened', prUrl: 'https://example/pr/9', costCents: 7 });
  assert.ok(out.includes('https://example/pr/9'));
  assert.ok(out.includes('$0.07'));
});

test('progress: every finished run names the prompt that drove it; a run still going does not', () => {
  for (const status of TERMINAL_STATUSES) {
    const out = renderProgressComment({ status, prompt: 'build@4', ...(status === 'pr_opened' ? { prUrl: 'https://example/pr/1' } : {}) });
    assert.ok(out.endsWith('<sub>quellbot · prompt `build@4`</sub>'), `${status}: ${out}`);
  }
  assert.ok(!renderProgressComment({ status: 'running', prompt: 'build@4' }).includes('build@4'));
  // A run from before prompts were recorded has nothing to name.
  assert.ok(!renderProgressComment({ status: 'no_fix', prompt: null }).includes('prompt'));
});

test('PR body: names the build prompt next to the model', () => {
  const body = renderPrBody({
    issueNumber: 7,
    report: REPORT,
    costCents: 12,
    model: 'claude-sonnet-5',
    baseSha: 'abcdef1234567890',
    subscriptionCovered: false,
    prompt: 'build@4',
  });
  assert.ok(body.includes('- Model: `claude-sonnet-5`\n- Prompt: `build@4`\n- Cost: $0.12'), body);
});

test("PR body: shows how the repository's setup and test commands went, and says when they did not all pass", () => {
  const body = (verification: NonNullable<RunReport['verification']>) =>
    renderPrBody({
      issueNumber: 7,
      report: { ...REPORT, verification },
      costCents: 0,
      model: 'm',
      baseSha: 'a'.repeat(40),
      subscriptionCovered: false,
    });
  const failed = body({
    attempted: true,
    passed: false,
    setup: [{ command: 'npm ci', exitCode: 0, summary: 'passed' }],
    commands: [
      { command: 'npm test', exitCode: 0, summary: 'passed' },
      { command: 'npm run lint', exitCode: 1, summary: 'failed' },
    ],
  });
  assert.ok(failed.includes('Setup, before the agent started (`verify.setupCommands`):\n- `npm ci` -> exit 0 (passed)'), failed);
  assert.ok(
    failed.includes('and they did **not** all pass:\n- `npm test` -> exit 0 (passed)\n- `npm run lint` -> exit 1 (failed)'),
    failed,
  );
  assert.ok(!failed.includes('No automated checks'));
  const passed = body({ attempted: true, passed: true, commands: [{ command: 'npm test', exitCode: 0, summary: 'passed' }] });
  assert.ok(passed.includes('again on this change, and they passed:\n- `npm test` -> exit 0 (passed)'), passed);
  assert.ok(!passed.includes('Setup, before'));
  const none = body({ attempted: false, notVerified: ['the repository names no test commands'] });
  assert.ok(none.includes('- No automated checks were run in the sandbox.'));
  assert.ok(none.includes('_Not verified:_ the repository names no test commands'));
});

test('PR body: a command with a backtick or a line break stays one code span', () => {
  const body = renderPrBody({
    issueNumber: 7,
    report: {
      ...REPORT,
      verification: {
        attempted: true,
        passed: true,
        commands: [{ command: 'echo `date`\n  && make test', exitCode: 0, summary: 'passed' }],
      },
    },
    costCents: 0,
    model: 'm',
    baseSha: 'a'.repeat(40),
    subscriptionCovered: false,
  });
  assert.ok(body.includes('- `` echo `date` && make test `` -> exit 0 (passed)'), body);
});

test('progress: in-progress shows the checklist with current phase bolded', () => {
  const out = renderProgressComment({ status: 'running', subPhase: 'fixing' });
  assert.ok(out.includes('working on this'));
  assert.ok(out.includes('**Implementing the fix**'));
});

import { fallbackPrTitle } from '../src/orchestrator/run.ts';

test('fallbackPrTitle: does not double a slug the title already has', () => {
  assert.equal(fallbackPrTitle('fix: tokenizer crash', 1), 'fix: tokenizer crash (#1)');
  assert.equal(fallbackPrTitle('Fix: Tokenizer crash', 2), 'Fix: Tokenizer crash (#2)');
  assert.equal(fallbackPrTitle('bug: broken parser', 3), 'bug: broken parser (#3)');
});

test('fallbackPrTitle: adds a prefix when the title has none', () => {
  assert.equal(fallbackPrTitle('Crash on empty input', 7), 'fix: Crash on empty input (#7)');
});
