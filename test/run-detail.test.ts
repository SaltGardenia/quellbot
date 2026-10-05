/**
 * The run detail page for a build the policy gate refused.
 *
 * The gate stores each reason as an object (`{ rule, path }`, plus a limit for
 * the size rules). The page used to treat them as strings and threw while
 * escaping one, so the run that most needs explaining was the one page that
 * would not render. This drives a real verdict from the gate through the store
 * and the console, and holds that the page names each rule and where it fired.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runPolicyGate, type FileChange } from '../src/domain/policy.ts';
import { get, install, seedRun, world } from './console-world.ts';

function change(path: string, o: Partial<FileChange> = {}): FileChange {
  return { path, additions: 1, deletions: 0, addedLines: ['x'], isBinary: false, newSize: 1, isSymlink: false, isSubmodule: false, ...o };
}

test('run detail: a policy-blocked build renders each rule and the path it fired on', async () => {
  const w = world();
  await install(w, 'acme', 7, { 100: 'acme/api' });
  const verdict = runPolicyGate([change('.github/workflows/ci.yml'), change('src/generated/api.ts'), change('src/ok.ts')], {
    maxChangedFiles: 2,
    maxChangedLines: 3000,
    maxBinaryBytes: 200_000,
    allowPaths: [],
    denyPaths: ['src/generated/**'],
  });
  assert.equal(verdict.pass, false, 'the gate refused the change');

  const id = await seedRun(w, { installationId: 7, repoId: 100, issue: 3, title: 'Touch the workflow', end: 'running' });
  await w.store.transitionRun(id, 'policy_check');
  await w.store.transitionRun(id, 'policy_blocked', { policyVerdict: verdict, report: { summary: 'blocked' } });

  const html = await get(w, 'acme', `/app/run/${id}`, ['acme/api']);
  assert.match(html, /Policy gate/);
  assert.match(html, /Blocked/);
  assert.match(html, /Protected path<\/span><span class="val">\.github\/workflows\/ci\.yml</, 'the protected path is named');
  assert.match(html, /Path denied by paths\.deny<\/span><span class="val">src\/generated\/api\.ts</, 'and the denied one');
  assert.match(html, /Too many changed files<\/span><span class="val">3 of 2 allowed</, 'a size rule says how far over it went');
  assert.doesNotMatch(html, /\[object Object\]/, 'no reason is printed as a bare object');
});
