/**
 * The review feature end to end: a pull request gets a progress comment that
 * becomes the summary, inline findings with a verdict, and an activity row. A
 * re-review resolves the threads the new commits addressed and approves.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createReviewFeature } from '../src/features/review/index.ts';
import { REVIEW_MARKER } from '../src/features/review/render.ts';
import type { WebhookPayload } from '../src/webhooks/payload.ts';
import { FakeRepoGitHub } from './helpers.ts';
import { featureWorld, INSTALLATION, REPO, ScriptedRunners } from './feature-world.ts';

const FILES = [
  { filename: 'src/a.ts', additions: 2, deletions: 0, status: 'added', patch: '@@ -0,0 +1,2 @@\n+const a = 1;\n+const b = 2;' },
];

function prPayload(over: WebhookPayload = {}): WebhookPayload {
  return {
    action: 'opened',
    repository: REPO,
    installation: INSTALLATION,
    pull_request: { number: 3, head: { ref: 'feature' }, user: { login: 'dev', type: 'User' } },
    ...over,
  };
}

const json = (v: unknown) => ({ text: JSON.stringify(v), costUsd: 0.05 });

test('review: posts inline findings, requests changes on a blocker, and records the review', async () => {
  const github = new FakeRepoGitHub({ files: FILES });
  const runners = new ScriptedRunners(() =>
    json({ summary: 'One real problem.', findings: [{ file: 'src/a.ts', line: 1, severity: 'blocker', note: 'a is never used' }] }),
  );
  const w = featureWorld({ github, runners });

  await createReviewFeature(w.deps).review(prPayload());

  assert.equal(github.reactions, 1);
  assert.equal(github.reviews.length, 1);
  const [review] = github.reviews;
  assert.equal(review!.event, 'REQUEST_CHANGES');
  assert.deepEqual(
    review!.comments.map((c) => [c.path, c.line]),
    [['src/a.ts', 1]],
  );
  // The progress comment was edited in place into the summary: one comment, not two.
  const onPr = github.commentsOn(3);
  assert.equal(onPr.length, 1);
  assert.ok(onPr[0]!.includes('Changes requested'));
  assert.ok(onPr[0]!.includes(REVIEW_MARKER));
  const rows = await w.activity.list('acme');
  assert.equal(rows[0]!.note, 'Reviewed PR #3');
  assert.equal(rows[0]!.costCents, 5);
});

test('review: a re-review resolves the addressed thread and approves', async () => {
  const github = new FakeRepoGitHub({
    files: FILES,
    threads: [
      {
        id: 'T1',
        isResolved: false,
        isOutdated: false,
        author: 'quellbot[bot]',
        body: '🔴 **blocker** a is never used\n\n<sub>quellbot · advisory.</sub>',
        path: 'src/a.ts',
        line: 1,
      },
    ],
  });
  const runners = new ScriptedRunners((call) =>
    call.user.includes('Your earlier review comments') ? json({ resolve: [1] }) : json({ summary: 'Looks right now.', findings: [] }),
  );
  const w = featureWorld({ github, runners });

  await createReviewFeature(w.deps).review(prPayload({ action: 'synchronize' }), true);

  assert.deepEqual(github.resolvedThreads, ['T1']);
  assert.equal(github.reviews[0]!.event, 'APPROVE');
  // The summary plus a fresh delta comment, so the author is notified.
  assert.equal(github.commentsOn(3).length, 2);
});

test("review: stays off for quellbot's own pull requests and for a disabled repo", async () => {
  const github = new FakeRepoGitHub({ files: FILES });
  const runners = new ScriptedRunners(() => json({ summary: 's', findings: [] }));
  const w = featureWorld({ github, runners });
  const feature = createReviewFeature(w.deps);

  await feature.review(prPayload({ pull_request: { number: 3, head: { ref: 'quellbot/issue-7' } } }));
  await w.tenant.setRepoSettings('acme/app', { enabled: false });
  await feature.review(prPayload());

  assert.equal(runners.prompts.length, 0);
  assert.deepEqual(github.comments, []);
});

test('review: a finding off the diff is snapped to the line it quotes, or folded into the summary by file', async () => {
  const github = new FakeRepoGitHub({ files: FILES });
  const runners = new ScriptedRunners(() =>
    json({
      summary: 'Two warnings.',
      findings: [
        // The model miscounted: `const b = 2;` is on line 2.
        { file: 'src/a.ts', line: 5, severity: 'warning', note: '`const b = 2;` shadows the config value' },
        // Nothing quoted and no such line: posting it inline would fail.
        { file: 'src/a.ts', line: 40, severity: 'warning', note: 'the module has no tests' },
      ],
    }),
  );
  const w = featureWorld({ github, runners });

  await createReviewFeature(w.deps).review(prPayload());

  assert.deepEqual(
    github.reviews[0]!.comments.map((c) => [c.path, c.line]),
    [['src/a.ts', 2]],
  );
  const summary = github.commentsOn(3)[0]!;
  assert.ok(summary.includes('`src/a.ts` - the module has no tests'), 'named by file, with no line');
  assert.ok(!summary.includes('src/a.ts:40'));
});

test('review: /review from someone without write access is ignored; from a maintainer it runs', async () => {
  const github = new FakeRepoGitHub({ files: FILES, permissions: { maintainer: 'write', visitor: 'read' } });
  const runners = new ScriptedRunners(() => json({ summary: 'Looks fine.', findings: [] }));
  const w = featureWorld({ github, runners });
  const feature = createReviewFeature(w.deps);

  await feature.review(prPayload({ action: 'created' }), true, 'visitor');
  assert.equal(runners.prompts.length, 0, 'nothing is spent on a request from a reader');
  assert.deepEqual(github.comments, []);
  assert.equal(github.reactions, 0);

  await feature.review(prPayload({ action: 'created' }), true, 'maintainer');
  assert.ok(runners.prompts.length > 0);
  assert.equal(github.reviews.length, 1);
});
