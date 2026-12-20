/**
 * The review feature end to end: a pull request gets a progress comment that
 * becomes the summary, inline findings with a verdict, and an activity row. A
 * re-review resolves the threads the new commits addressed and approves.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createReviewFeature } from '../src/features/review/index.ts';
import { REVIEW_MARKER, renderFailedReview } from '../src/features/review/render.ts';
import { configureModelDefaults, modelDefaultsFrom } from '../src/lanes/model-catalog.ts';
import type { WebhookPayload } from '../src/webhooks/payload.ts';
import { RestGitHubClient } from '../src/adapters/github/rest-client.ts';
import { FakeRepoGitHub, withFetch } from './helpers.ts';
import { featureWorld, INSTALLATION, REPO, ScriptedRunners } from './feature-world.ts';
import { promptStamp } from '../src/prompts/index.ts';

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
  // The summary, the formal review and each inline finding name the prompt
  // that wrote them, and so does the activity row.
  const stamp = `prompt \`${promptStamp('review')}\``;
  assert.ok(onPr[0]!.includes(stamp), 'summary');
  assert.ok(review!.body.includes(stamp), 'formal review');
  assert.ok(
    review!.comments.every((c) => c.body.includes(stamp)),
    'inline findings',
  );
  assert.equal(rows[0]!.prompt, promptStamp('review'));
});

test('review: a run that never answers says so, names the likely causes and how to retry', async () => {
  // An empty reply is no answer either.
  for (const reply of [null, { text: ' \n' }]) {
    const github = new FakeRepoGitHub({ files: FILES });
    const w = featureWorld({ github, runners: new ScriptedRunners(() => reply) });

    await createReviewFeature(w.deps).review(prPayload());

    assert.equal(github.reviews.length, 0, 'no review is submitted');
    const onPr = github.commentsOn(3);
    assert.equal(onPr.length, 1, 'the progress comment is replaced, not joined by a second one');
    assert.match(onPr[0]!, /ended without an answer/);
    assert.match(onPr[0]!, /sandbox did not start, or the model provider refused the credential/);
    assert.match(onPr[0]!, /comment `\/review` or push a commit/);
    assert.ok(onPr[0]!.includes(REVIEW_MARKER), 'a later review updates this comment');
    assert.ok(!onPr[0]!.includes('Reading the diff'), 'the progress steps are gone');
  }
});

test('review: the help link in a failed review goes to a section the docs have', () => {
  const [, page, section] = /quellbot\.dev\/docs\/([\w/-]+)#([\w-]+)/.exec(renderFailedReview(false)) ?? [];
  const text = readFileSync(new URL(`../docs/${page}.md`, import.meta.url), 'utf8');
  const sections = [...text.matchAll(/^#+ (.+)$/gm)].map((m) => m[1]!.toLowerCase().replace(/[^\w]+/g, '-'));
  assert.ok(sections.includes(section!), `${page}.md has #${section}`);
});

test('review: a model that answers with something else is told apart from one that never answered', async () => {
  const github = new FakeRepoGitHub({ files: FILES });
  const w = featureWorld({ github, runners: new ScriptedRunners(() => ({ text: 'Looks good to me!' })) });

  await createReviewFeature(w.deps).review(prPayload());

  const [comment] = github.commentsOn(3);
  assert.match(comment!, /answered, but not with a review/);
  assert.doesNotMatch(comment!, /credential/, 'it does not send people to check a credential that works');
  assert.match(comment!, /comment `\/review`/);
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
  // The delta also names the thread check, because it decided what was fixed.
  const delta = github.commentsOn(3).find((b) => b.includes('quellbot re-review'))!;
  assert.ok(delta.includes(`prompt \`${promptStamp('review')}\` + \`${promptStamp('resolve-threads')}\``), delta);
  assert.equal((await w.activity.list('acme'))[0]!.prompt, `${promptStamp('review')}, ${promptStamp('resolve-threads')}`);
});

const WITH_WALKTHROUGH = json({
  summary: 'Two small issues.',
  walkthrough: [{ file: 'src/a.ts', change: 'Adds two constants.' }],
  findings: [
    { file: 'src/a.ts', line: 40, severity: 'warning', note: 'the module has no tests' },
    { file: 'src/a.ts', line: 41, severity: 'nit', note: 'name the constants' },
  ],
});

test('review: comments.verbosity normal folds the walkthrough and every section but the blockers', async () => {
  const github = new FakeRepoGitHub({ files: FILES });
  const w = featureWorld({ github, runners: new ScriptedRunners(() => WITH_WALKTHROUGH) });

  await createReviewFeature(w.deps).review(prPayload());

  const summary = github.commentsOn(3)[0]!;
  assert.match(summary, /<details><summary>📋 Walkthrough/);
  assert.match(summary, /<details><summary>🟠 Warnings \(1\)/);
});

test('review: comments.verbosity quiet leaves the walkthrough out but never a finding', async () => {
  const github = new FakeRepoGitHub({ files: FILES, rawConfig: { version: 1, comments: { verbosity: 'quiet' } } });
  const w = featureWorld({ github, runners: new ScriptedRunners(() => WITH_WALKTHROUGH) });

  await createReviewFeature(w.deps).review(prPayload());

  const summary = github.commentsOn(3)[0]!;
  assert.doesNotMatch(summary, /Walkthrough/);
  assert.ok(summary.includes('the module has no tests'));
  assert.ok(summary.includes('name the constants'));
});

test('review: comments.verbosity detailed opens the walkthrough and every finding section', async () => {
  const github = new FakeRepoGitHub({ files: FILES, rawConfig: { version: 1, comments: { verbosity: 'detailed' } } });
  const w = featureWorld({ github, runners: new ScriptedRunners(() => WITH_WALKTHROUGH) });

  await createReviewFeature(w.deps).review(prPayload());

  const summary = github.commentsOn(3)[0]!;
  assert.match(summary, /<details open><summary>📋 Walkthrough/);
  assert.match(summary, /<details open><summary>🟠 Warnings \(1\)/);
  assert.match(summary, /<details open><summary>🔵 Nits \(1\)/);
});

test('review: an invalid quellbot.yml names the problem in the summary', async () => {
  const github = new FakeRepoGitHub({
    files: FILES,
    rawConfig: { version: 1, comments: { verbosity: 'loud' } },
  });
  const w = featureWorld({ github, runners: new ScriptedRunners(() => WITH_WALKTHROUGH) });

  await createReviewFeature(w.deps).review(prPayload());

  const summary = github.commentsOn(3)[0]!;
  assert.match(summary, /`\.github\/quellbot\.yml` is invalid, so this review used the defaults/);
  assert.ok(summary.includes("`comments.verbosity` must be 'quiet', 'normal', or 'detailed'"), summary);
});

test('review: a valid quellbot.yml adds no config warning to the summary', async () => {
  const github = new FakeRepoGitHub({ files: FILES, rawConfig: { version: 1 } });
  const w = featureWorld({ github, runners: new ScriptedRunners(() => WITH_WALKTHROUGH) });

  await createReviewFeature(w.deps).review(prPayload());

  assert.doesNotMatch(github.commentsOn(3)[0]!, /is invalid, so this review used the defaults/);
});

test('review: a quiet re-review updates the summary and resolves threads without a second comment', async () => {
  const github = new FakeRepoGitHub({
    files: FILES,
    rawConfig: { version: 1, comments: { verbosity: 'quiet' } },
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
  const onPr = github.commentsOn(3);
  assert.equal(onPr.length, 1, 'only the summary, updated in place');
  assert.ok(onPr[0]!.includes('Looks right now.'));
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

test('review: a deployment DEFAULT_MODEL is the model a review runs on when nobody picked one', async () => {
  configureModelDefaults(modelDefaultsFrom({ DEFAULT_MODEL: 'claude-opus-5-20270101', DEFAULT_MODEL_TIER: 'sonnet' }));
  try {
    const github = new FakeRepoGitHub({ files: FILES });
    const runners = new ScriptedRunners(() => json({ summary: 'Fine.', findings: [] }));
    const w = featureWorld({ github, runners });
    await createReviewFeature(w.deps).review(prPayload());
    assert.ok(runners.prompts.length > 0, 'the review ran');
    for (const call of runners.prompts) assert.equal(call.model, 'claude-opus-5-20270101');
  } finally {
    configureModelDefaults(modelDefaultsFrom({}));
  }
});

// A re-review after a push, on a small history: main forked at m0, the pull
// request's first commit p1 was reviewed, and meanwhile another pull request
// landed on main as m1, touching a file this one never does.
const PR_A = FILES[0]!;
const PR_B = { filename: 'src/b.ts', additions: 1, deletions: 0, status: 'added', patch: '@@ -0,0 +1 @@\n+export const b = 2;' };
const OTHER = { filename: 'src/other.ts', additions: 1, deletions: 0, status: 'added', patch: '@@ -0,0 +1 @@\n+export const other = 3;' };
const RESOLVE_ASK = 'Your earlier review comments';

/** quellbot's own open thread on the pull request's first file, from the first review. */
const PRIOR_THREAD = {
  id: 'T1',
  isResolved: false,
  isOutdated: false,
  author: 'quellbot[bot]',
  body: '🔴 **blocker** a is never used\n\n<sub>quellbot · advisory.</sub>',
  path: 'src/a.ts',
  line: 1,
};

/** A model that raises one warning on every file it is shown, and resolves the first prior thread. */
function warnOnEveryFile(): ScriptedRunners {
  return new ScriptedRunners((call) => {
    if (call.user.includes(RESOLVE_ASK)) return json({ resolve: [1] });
    const shown = [PR_A, PR_B, OTHER].filter((f) => call.user.includes(`--- ${f.filename} (`));
    return json({
      summary: 'Checked.',
      findings: shown.map((f) => ({ file: f.filename, line: 1, severity: 'warning', note: `look again at ${f.filename}` })),
    });
  });
}

/** The files the review itself was shown (not the thread-resolution check). */
function reviewedFiles(runners: ScriptedRunners): string[] {
  const asks = runners.prompts.filter((p) => !p.user.includes(RESOLVE_ASK));
  return [PR_A, PR_B, OTHER].map((f) => f.filename).filter((name) => asks.some((p) => p.user.includes(`--- ${name} (`)));
}

/** Everything quellbot said on the pull request: comments, review bodies and inline notes. */
function everythingSaid(github: FakeRepoGitHub): string {
  return [...github.commentsOn(3), ...github.reviews.flatMap((r) => [r.body, ...r.comments.map((c) => `${c.path}: ${c.body}`)])].join('\n');
}

const pushed = (before: string, after: string) => prPayload({ action: 'synchronize', before, after });

test('review: a re-review of a plain push reviews only the new commits', async () => {
  const github = new FakeRepoGitHub({
    files: [PR_A, PR_B],
    threads: [PRIOR_THREAD],
    history: {
      commits: {
        m0: { parents: [] },
        p1: { parents: ['m0'], files: [PR_A] },
        p2: { parents: ['p1'], files: [PR_B] },
        m1: { parents: ['m0'], files: [OTHER] },
      },
      branches: { main: 'm1' },
    },
  });
  const runners = warnOnEveryFile();
  const w = featureWorld({ github, runners });

  await createReviewFeature(w.deps).review(pushed('p1', 'p2'), true);

  assert.deepEqual(reviewedFiles(runners), ['src/b.ts']);
  assert.deepEqual(
    github.reviews[0]!.comments.map((c) => c.path),
    ['src/b.ts'],
  );
  assert.deepEqual(github.resolvedThreads, ['T1']);
  assert.ok(github.commentsOn(3)[0]!.includes('Re-reviewed after new commits.'));
});

test('review: a rebase with no new changes comments on nothing the pull request does not touch', async () => {
  const github = new FakeRepoGitHub({
    files: [PR_A],
    threads: [PRIOR_THREAD],
    history: {
      commits: {
        m0: { parents: [] },
        p1: { parents: ['m0'], files: [PR_A] },
        m1: { parents: ['m0'], files: [OTHER] },
        // p1 replayed onto the new main and force-pushed.
        r1: { parents: ['m1'], files: [PR_A] },
      },
      branches: { main: 'm1' },
    },
  });
  const runners = warnOnEveryFile();
  const w = featureWorld({ github, runners });

  await createReviewFeature(w.deps).review(pushed('p1', 'r1'), true);

  assert.deepEqual(reviewedFiles(runners), ['src/a.ts']);
  assert.ok(!everythingSaid(github).includes('src/other.ts'), 'nothing about a file that came in with the base branch');
  assert.deepEqual(github.resolvedThreads, ['T1']);
  assert.ok(github.commentsOn(3)[0]!.includes('rebased or force-pushed'), 'the summary says why it read the whole pull request');
});

test("review: a rebase with new changes reviews the pull request's own changes, not the base branch's", async () => {
  const github = new FakeRepoGitHub({
    files: [PR_A, PR_B],
    threads: [PRIOR_THREAD],
    history: {
      commits: {
        m0: { parents: [] },
        p1: { parents: ['m0'], files: [PR_A] },
        m1: { parents: ['m0'], files: [OTHER] },
        r1: { parents: ['m1'], files: [PR_A] },
        r2: { parents: ['r1'], files: [PR_B] },
      },
      branches: { main: 'm1' },
    },
  });
  const runners = warnOnEveryFile();
  const w = featureWorld({ github, runners });

  await createReviewFeature(w.deps).review(pushed('p1', 'r2'), true);

  assert.deepEqual(reviewedFiles(runners), ['src/a.ts', 'src/b.ts']);
  assert.ok(!everythingSaid(github).includes('src/other.ts'));
  assert.deepEqual(github.resolvedThreads, ['T1']);
  assert.ok(github.commentsOn(3)[0]!.includes('rebased or force-pushed'));
});

test('review: a push that merges the base branch in reviews the pull request in full, not the merged commits', async () => {
  const github = new FakeRepoGitHub({
    files: [PR_A, PR_B],
    history: {
      commits: {
        m0: { parents: [] },
        p1: { parents: ['m0'], files: [PR_A] },
        m1: { parents: ['m0'], files: [OTHER] },
        x1: { parents: ['p1', 'm1'] },
        p2: { parents: ['x1'], files: [PR_B] },
      },
      branches: { main: 'm1' },
    },
  });
  const runners = warnOnEveryFile();
  const w = featureWorld({ github, runners });

  await createReviewFeature(w.deps).review(pushed('p1', 'p2'), true);

  assert.deepEqual(reviewedFiles(runners), ['src/a.ts', 'src/b.ts']);
  assert.ok(!everythingSaid(github).includes('src/other.ts'));
  assert.ok(github.commentsOn(3)[0]!.includes('base branch was merged into it'));
});

test('review: the REST client reads how two commits relate and their merge base from the compare API', async () => {
  const client = new RestGitHubClient({ owner: 'acme', repo: 'app', token: 't', log: () => {} });
  const asked: string[] = [];
  const answers = [
    {
      status: 'diverged',
      merge_base_commit: { sha: 'm0' },
      files: [{ filename: 'src/a.ts', additions: 1, deletions: 0, status: 'added', patch: '+a' }],
    },
    { status: 'something-new', merge_base_commit: { sha: 'm1' } },
  ];
  await withFetch(
    (url) => {
      asked.push(url);
      return new Response(JSON.stringify(answers[asked.length - 1]), { status: 200 });
    },
    async () => {
      assert.deepEqual(await client.compare('main', 'r1'), {
        status: 'diverged',
        mergeBase: 'm0',
        files: [{ filename: 'src/a.ts', additions: 1, deletions: 0, status: 'added', patch: '+a' }],
      });
      // A status GitHub has not used before is not taken as "the old head is an ancestor".
      assert.equal((await client.compare('p1', 'r1')).status, 'diverged');
    },
  );
  assert.equal(asked[0], 'https://api.github.com/repos/acme/app/compare/main...r1');
});
