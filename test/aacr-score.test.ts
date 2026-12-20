import { test } from 'node:test';
import assert from 'node:assert/strict';
import { judgeSaysMatch, linesClose, matchComments, summarize, type BenchComment } from '../scripts/bench/aacr-score.ts';

const c = (path: string, from: number | null, to: number | null, note: string): BenchComment => ({
  path,
  side: 'right',
  fromLine: from,
  toLine: to,
  note,
});
// A judge that matches when both notes share the same leading word.
const sameWord = async (a: string, b: string): Promise<boolean> => a.split(' ')[0] === b.split(' ')[0];

test('linesClose: overlap or a gap of at most k lines', () => {
  assert.equal(linesClose(10, 12, 12, 14), true); // overlap
  assert.equal(linesClose(10, 12, 13, 14), true); // gap of 1
  assert.equal(linesClose(10, 12, 14, 16), false); // gap of 2
  assert.equal(linesClose(14, 16, 10, 12), false); // either order
  assert.equal(linesClose(10, 12, 14, 16, 2), true);
});

test('matchComments: a comment in another file or far away never reaches the judge', async () => {
  let calls = 0;
  const judge = async (): Promise<boolean> => {
    calls++;
    return true;
  };
  const refs = await matchComments([c('a.ts', 10, 10, 'leak')], [c('b.ts', 10, 10, 'leak'), c('a.ts', 40, 40, 'leak')], judge);
  assert.equal(calls, 0);
  assert.equal(refs[0]!.lineMatch, false);
  assert.equal(refs[0]!.semanticMatch, false);
});

test('matchComments: a right location with a different concern is a line match only', async () => {
  const refs = await matchComments([c('a.ts', 10, 12, 'leak here')], [c('a.ts', 11, 11, 'naming here')], sameWord);
  assert.equal(refs[0]!.lineMatch, true);
  assert.equal(refs[0]!.semanticMatch, false);
});

test('matchComments: one generated comment satisfies at most one reference', async () => {
  const refs = await matchComments(
    [c('a.ts', 10, 10, 'leak one'), c('a.ts', 10, 10, 'leak two')],
    [c('a.ts', 10, 10, 'leak found')],
    sameWord,
  );
  assert.deepEqual(
    refs.map((r) => r.semanticMatch),
    [true, false],
  );
});

test('matchComments: a finding without a line is compared anywhere in its file', async () => {
  const refs = await matchComments([c('a.ts', 200, 210, 'race')], [c('a.ts', null, null, 'race condition')], sameWord);
  assert.equal(refs[0]!.semanticMatch, true);
});

test('summarize: micro-averaged precision, recall and F1, rounded as upstream', () => {
  const s = summarize({ expected: 10, generated: 4, lineMatches: 3, semanticMatches: 2 });
  assert.equal(s.precision, 0.5);
  assert.equal(s.recall, 0.2);
  assert.equal(s.f1, 0.286);
  assert.equal(summarize({ expected: 5, generated: 0, lineMatches: 0, semanticMatches: 0 }).f1, 0);
});

test('judgeSaysMatch: reads the judge the way upstream does', () => {
  assert.equal(judgeSaysMatch('Yes'), true);
  assert.equal(judgeSaysMatch('yes, same issue'), true);
  assert.equal(judgeSaysMatch('No'), false);
  assert.equal(judgeSaysMatch('No, not yes'), false);
  assert.equal(judgeSaysMatch('They are equivalent.'), true);
});
