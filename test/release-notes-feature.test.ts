/**
 * Release notes end to end: a published release gets drafted notes as a
 * commit comment on its tag, from the commits since the previous release.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createReleaseNotesFeature } from '../src/features/release-notes/index.ts';
import type { WebhookPayload } from '../src/webhooks/payload.ts';
import { FakeRepoGitHub } from './helpers.ts';
import { featureWorld, INSTALLATION, overCapWorld, REPO, ScriptedRunners } from './feature-world.ts';
import { promptStamp } from '../src/prompts/index.ts';

const published: WebhookPayload = {
  action: 'published',
  repository: REPO,
  installation: INSTALLATION,
  release: { tag_name: 'v1.1.0', name: 'Autumn', html_url: 'https://github.com/acme/app/releases/tag/v1.1.0' },
};

test('release notes: drafts notes on the tag from the commits since the last release', async () => {
  const github = new FakeRepoGitHub({
    releases: [
      { tag_name: 'v1.1.0', draft: false, prerelease: false },
      { tag_name: 'v1.0.0', draft: false, prerelease: false },
    ],
    commits: [
      { sha: '1', message: 'fix: parser crash', author: 'dev' },
      { sha: '2', message: 'feat: dark mode', author: 'dev' },
    ],
  });
  const runners = new ScriptedRunners(() => ({ text: '## Fixes\n- parser crash\n## Features\n- dark mode' }));
  const w = featureWorld({ github, runners });

  await createReleaseNotesFeature(w.deps).draft(published);

  assert.ok(runners.prompts[0]!.user.includes('fix: parser crash'));
  assert.equal(github.commitComments.length, 1);
  const { sha, body } = github.commitComments[0]!;
  assert.equal(sha, 'v1.1.0');
  assert.ok(body.startsWith('### quellbot · release notes draft for v1.1.0\n\n## Fixes'));
  assert.ok(body.includes('Drafted from 2 commit(s) since v1.0.0'));
  assert.ok(body.includes(`prompt \`${promptStamp('release-notes')}\``), 'the footer names the prompt');
  const [row] = await w.activity.list('acme');
  assert.equal(row!.note, 'Drafted release notes for v1.1.0');
  assert.equal(row!.prompt, promptStamp('release-notes'));
});

test('release notes: the first release has nothing to compare against, so nothing is drafted', async () => {
  const github = new FakeRepoGitHub({ releases: [{ tag_name: 'v1.1.0', draft: false, prerelease: false }] });
  const runners = new ScriptedRunners(() => ({ text: 'never' }));
  const w = featureWorld({ github, runners });

  await createReleaseNotesFeature(w.deps).draft(published);

  assert.equal(runners.prompts.length, 0);
  assert.deepEqual(github.commitComments, []);
});

const TWO_RELEASES = {
  releases: [
    { tag_name: 'v1.1.0', draft: false, prerelease: false },
    { tag_name: 'v1.0.0', draft: false, prerelease: false },
  ],
  commits: [{ sha: '1', message: 'fix: parser crash', author: 'dev' }],
};

test('release notes: a repository can turn them off on its default branch', async () => {
  const github = new FakeRepoGitHub({ ...TWO_RELEASES, rawConfig: { version: 1, releaseNotes: { enabled: false } } });
  const runners = new ScriptedRunners(() => ({ text: 'never' }));
  const w = featureWorld({ github, runners });

  await createReleaseNotesFeature(w.deps).draft(published);

  assert.equal(runners.prompts.length, 0);
  assert.deepEqual(github.commitComments, []);
});

test('release notes: an account over its monthly cap gets no draft, and no model runs', async () => {
  const github = new FakeRepoGitHub(TWO_RELEASES);
  const runners = new ScriptedRunners(() => ({ text: 'never' }));
  const w = await overCapWorld({ github, runners });

  await createReleaseNotesFeature(w.deps).draft(published);

  assert.equal(runners.prompts.length, 0);
  assert.deepEqual(github.commitComments, []);
});
