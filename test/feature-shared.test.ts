/**
 * The helpers every feature shares: the comment chrome, the activity cost,
 * the webhook preamble and the one verdict function.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activityCostCents } from '../src/features/shared/activity.ts';
import { advisoryFooter, renderComment } from '../src/features/shared/comment.ts';
import { webhookTarget } from '../src/features/shared/preamble.ts';
import type { Finding } from '../src/features/review/analyze.ts';
import { verdictFor } from '../src/features/review/render.ts';
import { featureWorld, INSTALLATION, REPO } from './feature-world.ts';

test('comment chrome: heading, body, footer and marker in the one layout', () => {
  assert.equal(renderComment({ body: 'Hello.' }), '### quellbot\n\nHello.');
  assert.equal(renderComment({ body: 'Hello.', footer: advisoryFooter() }), '### quellbot\n\nHello.\n\n<sub>quellbot · advisory.</sub>');
  assert.equal(
    renderComment({ heading: 'quellbot review', body: 'Nothing.', marker: '<!-- m -->' }),
    '### quellbot review\n\nNothing.\n<!-- m -->',
  );
  assert.equal(
    renderComment({ heading: null, body: 'An answer.', footer: advisoryFooter('m1') }),
    'An answer.\n\n<sub>quellbot · advisory · model `m1`.</sub>',
  );
});

test('activity cost: the CLI cost wins, rounds up, and never over-counts a float', () => {
  assert.equal(activityCostCents({ costUsd: 0.12, model: 'x' }), 12);
  assert.equal(activityCostCents({ costUsd: 0.121, model: 'x' }), 13);
  assert.equal(activityCostCents({ costUsd: 0, model: 'x' }), 0);
  assert.equal(activityCostCents({ model: 'x' }), 0);
});

test('preamble: resolves the target, keeps the repo name, and honours the switches', async () => {
  const w = featureWorld();
  const payload = { repository: REPO, installation: INSTALLATION };

  const t = await webhookTarget(w.deps, payload, 3, { remember: true });
  assert.equal(t?.repoFullName, 'acme/app');
  assert.equal(t?.accountLogin, 'acme');
  assert.equal(t?.subject, 3);
  assert.equal(w.deps.repoNames.get('100'), 'acme/app');

  assert.equal(await webhookTarget(w.deps, payload, undefined), null, 'no subject');
  assert.equal(await webhookTarget(w.deps, { repository: REPO }, 3), null, 'no installation');
  assert.equal(await webhookTarget(w.deps, payload, 3, { enabled: () => false }), null, 'feature off');
  await w.tenant.setRepoSettings('acme/app', { enabled: false });
  assert.equal(await webhookTarget(w.deps, payload, 3), null, 'repo off');
});

test('preamble: settings belong to the account the App is installed on, whoever was linked before', async () => {
  const w = featureWorld();
  await w.tenant.linkInstallation(INSTALLATION.id, 'someone-who-signed-in');
  assert.equal((await webhookTarget(w.deps, { repository: REPO, installation: INSTALLATION }, 3))?.accountLogin, 'acme');
  assert.equal(w.tenant.accountForInstallation(INSTALLATION.id), 'acme', 'the installation now points at its owner');
});

test('verdict: an open earlier finding holds an otherwise clean re-review at comment', () => {
  const nit: Finding = { file: 'a', line: 1, severity: 'nit', note: 'x' };
  assert.equal(verdictFor([nit]), 'approve');
  assert.equal(verdictFor([nit], 1), 'comment');
  assert.equal(verdictFor([{ ...nit, severity: 'blocker' }], 1), 'request_changes');
});
