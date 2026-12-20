/**
 * Where a review's findings go: inline on a line the diff shows, snapped to the
 * line holding the code they quote, or into the summary as a general note.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Finding } from '../src/features/review/analyze.ts';
import { describePlacement, diffHunks, placeFindings } from '../src/features/review/positions.ts';

// Two hunks of src/run.ts: new lines 10 to 14, then 40 to 42.
const FILES = [
  {
    filename: 'src/run.ts',
    patch: [
      '@@ -10,4 +10,5 @@ export function run() {',
      '   const timer = setTimeout(stop, ms);',
      '-  await work();',
      '+  const result = await work();',
      '+  if (!result) return null;',
      '   log.info("done");',
      '   return result;',
      '@@ -38,3 +39,3 @@ function stop() {',
      '   cleanup();',
      '-  process.exit(1);',
      '+  process.exitCode = 1;',
      ' }',
    ].join('\n'),
  },
  { filename: 'README.md', patch: '@@ -1,1 +1,2 @@\n # Title\n+More text.' },
];

const HUNKS = diffHunks(FILES);

const finding = (over: Partial<Finding>): Finding => ({ file: 'src/run.ts', severity: 'warning', note: 'a note', ...over });

test('diffHunks: numbers added and context lines on the new side, per hunk, skipping removed lines', () => {
  const hunks = HUNKS.get('src/run.ts')!;
  assert.deepEqual(
    hunks.map((h) => h.map((l) => l.line)),
    [
      [10, 11, 12, 13, 14],
      [39, 40, 41],
    ],
  );
  assert.equal(hunks[0]![1]!.text, '  const result = await work();');
});

test('placeFindings: a finding on a commentable line stays inline untouched', () => {
  const f = finding({ line: 12, endLine: 12, suggestion: '  if (result == null) return null;' });
  const p = placeFindings([f], HUNKS);
  assert.deepEqual(p.inline, [f]);
  assert.deepEqual(p.summary, []);
  assert.deepEqual(p.stats, { kept: 1, snapped: 0, moved: 0 });
});

test('placeFindings: a multi-line range inside one hunk keeps its suggestion', () => {
  const f = finding({ line: 11, endLine: 12, suggestion: 'a\nb' });
  assert.deepEqual(placeFindings([f], HUNKS).inline, [f]);
});

test('placeFindings: a range that leaves the hunk narrows to its first line and drops the suggestion', () => {
  const p = placeFindings([finding({ line: 13, endLine: 20, suggestion: 'x' })], HUNKS);
  assert.deepEqual(p.inline, [finding({ line: 13 })]);
  assert.equal(p.stats.kept, 1);
});

test('placeFindings: an off-diff line whose quoted code is in the nearest hunk snaps to that line', () => {
  // The model counted to line 17, but the code it quotes is on line 12.
  const f = finding({ line: 17, endLine: 18, note: '`if (!result) return null;` hides a failed `work()` call', suggestion: 'x' });
  const p = placeFindings([f], HUNKS);
  assert.deepEqual(p.inline, [finding({ line: 12, note: f.note })]);
  assert.deepEqual(p.stats, { kept: 0, snapped: 1, moved: 0 });
});

test('placeFindings: among several lines holding the quote, the one nearest the reported line wins', () => {
  // `result` appears on lines 11, 12 and 14; the model said 16.
  const p = placeFindings([finding({ line: 16, note: 'returns `result` unchecked' })], HUNKS);
  assert.equal(p.inline[0]!.line, 14);
});

test('placeFindings: only the nearest hunk is searched for the quote', () => {
  // Line 45 is nearest the second hunk; the quoted code lives only in the first.
  const p = placeFindings([finding({ line: 45, note: '`const result = await work()` can throw' })], HUNKS);
  assert.deepEqual(p.inline, []);
  assert.equal(p.stats.moved, 1);
});

test('placeFindings: an off-diff finding with no matching quote becomes a general note naming its file', () => {
  const f = finding({ line: 99, endLine: 100, note: 'this branch is never reached', suggestion: 'x' });
  const p = placeFindings([f], HUNKS);
  assert.deepEqual(p.inline, []);
  assert.deepEqual(p.summary, [{ file: 'src/run.ts', severity: 'warning', note: 'this branch is never reached' }]);
  assert.deepEqual(p.stats, { kept: 0, snapped: 0, moved: 1 });
});

test('placeFindings: a quote too short to locate anything is not used to snap', () => {
  const p = placeFindings([finding({ line: 30, note: 'rename `ms`' })], HUNKS);
  assert.equal(p.stats.moved, 1);
});

test('placeFindings: a finding on a file the diff does not show is moved to the summary', () => {
  const p = placeFindings([finding({ file: 'src/other.ts', line: 3, note: '`const timer` leaks' })], HUNKS);
  assert.deepEqual(p.summary, [{ file: 'src/other.ts', severity: 'warning', note: '`const timer` leaks' }]);
  assert.equal(p.stats.moved, 1);
});

test('placeFindings: praise and line-less findings stay in the summary and are not counted as moved', () => {
  const praise = finding({ severity: 'praise', line: 12, note: 'nice' });
  const fileLevel = finding({ note: 'add a test for this module' });
  const p = placeFindings([praise, fileLevel], HUNKS);
  assert.deepEqual(p.summary, [praise, fileLevel]);
  assert.deepEqual(p.stats, { kept: 0, snapped: 0, moved: 0 });
});

test('describePlacement: says what moved, or nothing when everything was on the diff', () => {
  assert.equal(describePlacement({ kept: 3, snapped: 0, moved: 0 }), '');
  assert.equal(describePlacement({ kept: 1, snapped: 2, moved: 1 }), '2 snapped to the quoted line, 1 moved to the summary');
});
