/**
 * The writing style (`comments.style` in quellbot.yml): 'plain', the default,
 * keeps the house rule of no em dashes; 'natural' drops it. The choice reaches
 * the system prompt of every prompt that carries the writing-style partial,
 * and nothing else about the prompt changes.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { COMMENT_STYLES } from '../src/config/schema.ts';
import { createCiTriageFeature } from '../src/features/ci-triage/index.ts';
import { createReleaseNotesFeature } from '../src/features/release-notes/index.ts';
import { createReplyFeature } from '../src/features/reply/index.ts';
import { createReviewFeature } from '../src/features/review/index.ts';
import { loadPromptLibrary, PROMPTS_DIR, renderPrompt, type PromptName, type PromptVars } from '../src/prompts/index.ts';
import { focusRulesBlock, reviewRules } from '../src/prompts/rules.ts';
import type { WebhookPayload } from '../src/webhooks/payload.ts';
import { FakeRepoGitHub } from './helpers.ts';
import { featureWorld, INSTALLATION, REPO, ScriptedRunners } from './feature-world.ts';

const PLAIN = 'Do not use em dashes in any text you write; use commas, periods, colons, or plain hyphens.';
const NATURAL = 'Write in clear, natural English, with whatever punctuation reads best.';
/** The prompts that write text people read in a comment, and so carry the style. */
const STYLED: PromptName[] = ['review', 'review-synth', 'reply', 'resolve-threads', 'ci-triage', 'release-notes'];
/** The variables a prompt needs: the review prompt carries the focused rules, here all of them. */
const vars = (name: PromptName): PromptVars => (name === 'review' ? { rules: focusRulesBlock(reviewRules()) } : {});

// ---- the prompts ----

test('style: the shipped styles are exactly the ones quellbot.yml accepts', () => {
  assert.deepEqual(loadPromptLibrary(PROMPTS_DIR).styles(), [...COMMENT_STYLES].sort());
});

test('style: plain is the default and keeps the no em dash rule', () => {
  for (const name of STYLED) {
    assert.equal(renderPrompt(name, vars(name)), renderPrompt(name, vars(name), 'plain'), name);
    assert.ok(renderPrompt(name, vars(name)).includes(PLAIN), name);
  }
});

test('style: natural swaps the punctuation rule for no rule, and changes nothing else', () => {
  for (const name of STYLED) {
    const natural = renderPrompt(name, vars(name), 'natural');
    assert.ok(!natural.includes(PLAIN), `${name} still carries the em dash rule`);
    assert.doesNotMatch(natural, /em dash/i, name);
    assert.equal(natural, renderPrompt(name, vars(name)).replace(PLAIN, NATURAL), name);
  }
});

test('style: prompts without the writing-style partial read the same in every style', () => {
  for (const name of ['plan', 'issue-labels'] as const) {
    const vars = name === 'issue-labels' ? { labels: 'bug - a bug', maxLabels: 2 } : {};
    assert.equal(renderPrompt(name, vars, 'natural'), renderPrompt(name, vars, 'plain'), name);
  }
});

test('style: an unknown style, or a style that holds a tag, is an error', () => {
  const dir = mkdtempSync(join(tmpdir(), 'quellbot-styles-'));
  mkdirSync(join(dir, '_partials'));
  mkdirSync(join(dir, 'styles'));
  writeFileSync(join(dir, 'styles', 'loud.md'), '---\nname: loud\nversion: 1\npurpose: test\n---\nShout {{x}}.\n');
  assert.throws(() => loadPromptLibrary(dir), /a writing style is plain text/);
  writeFileSync(join(dir, 'styles', 'loud.md'), '---\nname: loud\nversion: 1\npurpose: test\n---\nShout.\n');
  const lib = loadPromptLibrary(dir);
  assert.equal(lib.style('loud'), 'Shout.');
  assert.throws(() => lib.style('quiet'), /unknown writing style "quiet"/);
});

// ---- the features: each one renders in the style the repository chose ----

const NATURAL_CONFIG = { version: 1, comments: { style: 'natural' } };

/** The system prompt of every model call, checked for the natural style. */
function assertNatural(runners: ScriptedRunners, what: string): void {
  assert.ok(runners.prompts.length > 0, `${what}: no model call`);
  for (const p of runners.prompts) {
    assert.ok(p.system.includes(NATURAL), `${what}: the system prompt is not in the natural style`);
    assert.ok(!p.system.includes(PLAIN), `${what}: the em dash rule is still there`);
  }
}

test('style: a review is written in the style the repository chose', async () => {
  const github = new FakeRepoGitHub({
    rawConfig: NATURAL_CONFIG,
    files: [{ filename: 'src/a.ts', additions: 1, deletions: 0, status: 'added', patch: '@@ -0,0 +1 @@\n+const a = 1;' }],
  });
  const runners = new ScriptedRunners(() => ({ text: JSON.stringify({ summary: 'Fine.', findings: [] }) }));
  const w = featureWorld({ github, runners });
  await createReviewFeature(w.deps).review({
    action: 'opened',
    repository: REPO,
    installation: INSTALLATION,
    pull_request: { number: 3, head: { ref: 'feature' }, user: { login: 'dev', type: 'User' } },
  });
  assertNatural(runners, 'review');
});

test('style: a repository that says nothing keeps the plain style', async () => {
  const github = new FakeRepoGitHub({
    files: [{ filename: 'src/a.ts', additions: 1, deletions: 0, status: 'added', patch: '@@ -0,0 +1 @@\n+const a = 1;' }],
  });
  const runners = new ScriptedRunners(() => ({ text: JSON.stringify({ summary: 'Fine.', findings: [] }) }));
  const w = featureWorld({ github, runners });
  await createReviewFeature(w.deps).review({
    action: 'opened',
    repository: REPO,
    installation: INSTALLATION,
    pull_request: { number: 3, head: { ref: 'feature' }, user: { login: 'dev', type: 'User' } },
  });
  assert.ok(runners.prompts[0]!.system.includes(PLAIN));
});

test('style: a reply is written in the style the repository chose', async () => {
  const github = new FakeRepoGitHub({ permissions: { dev: 'write' }, rawConfig: NATURAL_CONFIG });
  const runners = new ScriptedRunners(() => ({ text: 'Because lookups are by key.' }));
  const w = featureWorld({ github, runners });
  const payload: WebhookPayload = {
    action: 'created',
    repository: REPO,
    installation: INSTALLATION,
    issue: { number: 3, pull_request: {} },
    comment: { body: '@quellbot why a Map here?', user: { login: 'dev', type: 'User' } },
  };
  await createReplyFeature(w.deps).replyInConversation(payload);
  assertNatural(runners, 'reply');
});

test('style: a CI triage is written in the style the repository chose', async () => {
  const github = new FakeRepoGitHub({
    rawConfig: NATURAL_CONFIG,
    jobs: [{ id: 1, name: 'test', conclusion: 'failure', steps: [{ name: 'npm test', conclusion: 'failure' }] }],
    logs: 'Error: expected 2, got 3',
    pullsForSha: [{ number: 3, state: 'open' }],
  });
  const runners = new ScriptedRunners(() => ({ text: 'The sum test fails.' }));
  const w = featureWorld({ github, runners });
  await createCiTriageFeature(w.deps).triage({
    action: 'completed',
    repository: REPO,
    installation: INSTALLATION,
    workflow_run: { id: 9, name: 'CI', conclusion: 'failure', head_sha: 'a'.repeat(40), head_branch: 'feature' },
  });
  assertNatural(runners, 'ci triage');
});

test('style: release notes are drafted in the style the repository chose', async () => {
  const github = new FakeRepoGitHub({
    rawConfig: NATURAL_CONFIG,
    releases: [
      { tag_name: 'v1.1.0', draft: false, prerelease: false },
      { tag_name: 'v1.0.0', draft: false, prerelease: false },
    ],
    commits: [{ sha: '1', message: 'fix: parser crash', author: 'dev' }],
  });
  const runners = new ScriptedRunners(() => ({ text: '## Fixes\n- parser crash' }));
  const w = featureWorld({ github, runners });
  await createReleaseNotesFeature(w.deps).draft({
    action: 'published',
    repository: REPO,
    installation: INSTALLATION,
    release: { tag_name: 'v1.1.0', name: 'Autumn' },
  });
  assertNatural(runners, 'release notes');
});
