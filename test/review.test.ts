import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitDiffByFile, packBatches, renderSummaryComment, renderReReviewDelta, inlineBody, parseLinkedIssues, type ReviewResult, type OpenThread, type Finding } from '../src/shared/review.ts';

// collectDiff frames each file as "\n--- <file> (...) ---\n<patch>\n".
function frame(file: string, patch: string): string {
  return `\n--- ${file} (modified, +1 -0) ---\n${patch}\n`;
}

test('splitDiffByFile: one segment per file, content preserved', () => {
  const diff = frame('a.ts', 'AAA') + frame('b.ts', 'BBB') + frame('c.ts', 'CCC');
  const segs = splitDiffByFile(diff);
  assert.equal(segs.length, 3);
  assert.match(segs[0]!, /a\.ts/);
  assert.match(segs[1]!, /b\.ts/);
  assert.match(segs[2]!, /c\.ts/);
  // Reassembling the segments reproduces the diff exactly (no bytes dropped).
  assert.equal(segs.join(''), diff);
});

test('splitDiffByFile: a diff with no file markers stays one segment', () => {
  assert.deepEqual(splitDiffByFile('just some text'), ['just some text']);
});

test('packBatches: groups files under the budget, splits when exceeded', () => {
  const segs = ['aaaa', 'bbbb', 'cccc']; // 4 chars each
  // budget 8 -> [aaaa+bbbb], [cccc]
  const batches = packBatches(segs, 8);
  assert.equal(batches.length, 2);
  assert.equal(batches[0], 'aaaabbbb');
  assert.equal(batches[1], 'cccc');
});

test('packBatches: empty input yields no batches, zero budget never loops', () => {
  assert.deepEqual(packBatches([], 100), []);
  // budget 0 must terminate and keep every byte, one segment per batch after the first.
  const b = packBatches(['a', 'b', 'c'], 0);
  assert.equal(b.join(''), 'abc');
  assert.equal(b.length, 3);
});

test('packBatches: an oversized single file becomes its own batch, never dropped', () => {
  const big = 'x'.repeat(100);
  const batches = packBatches(['small', big, 'tiny'], 10);
  // every input byte survives across the batches
  assert.equal(batches.join(''), 'small' + big + 'tiny');
  assert.ok(batches.some((b) => b.includes(big)));
});

test('renderSummaryComment: large PR gets a non-blocking split note, still shows the review', () => {
  const r: ReviewResult = { summary: 'Looks fine.', findings: [] };
  const body = renderSummaryComment(r, 'claude-sonnet-5', [], { reReview: false, placedCount: 0, largeAdds: 9000, largeThreshold: 7000 });
  assert.match(body, /9,000 lines/);
  assert.match(body, /reviewed it anyway/i);
  assert.match(body, /Looks fine\./); // the actual review is still present
});

test('renderSummaryComment: normal PR has no split note', () => {
  const r: ReviewResult = { summary: 'All good.', findings: [] };
  const body = renderSummaryComment(r, 'claude-sonnet-5', [], { reReview: false, placedCount: 0 });
  assert.doesNotMatch(body, /over your/i);
});

test('renderReReviewDelta: separates fixed, still-open, and new', () => {
  const fixed: OpenThread[] = [{ id: 'a', file: 'src/a.ts', line: 10, note: 'null deref' }];
  const remaining: OpenThread[] = [{ id: 'b', file: 'src/b.ts', line: 5, note: 'missing await' }];
  const newFindings: Finding[] = [{ file: 'src/c.ts', line: 3, severity: 'blocker', note: 'new race condition' }];
  const body = renderReReviewDelta({ fixed, remaining, newFindings, placedCount: 1, model: 'claude-sonnet-5' });
  assert.match(body, /Fixed since the last review \(1\)/);
  assert.match(body, /src\/a\.ts:10/);
  assert.match(body, /Still open \(1\)/);
  assert.match(body, /src\/b\.ts:5/);
  assert.match(body, /New in these commits \(1\)/);
  assert.match(body, /new race condition/);
});

test('renderReReviewDelta: says nothing changed when all three are empty', () => {
  const body = renderReReviewDelta({ fixed: [], remaining: [], newFindings: [], placedCount: 0, model: 'claude-sonnet-5' });
  assert.match(body, /previous review still stands/i);
  assert.doesNotMatch(body, /Fixed since/);
});

test('inlineBody: renders a committable suggestion fence when a suggestion is present', () => {
  const f: Finding = { file: 'src/a.ts', line: 4, severity: 'warning', note: 'guard the null', suggestion: 'if (x != null) use(x);' };
  const body = inlineBody(f);
  assert.match(body, /```suggestion\nif \(x != null\) use\(x\);\n```/);
});

test('inlineBody: no suggestion fence for a plain finding', () => {
  const f: Finding = { file: 'src/a.ts', line: 4, severity: 'nit', note: 'consider renaming' };
  assert.doesNotMatch(inlineBody(f), /```suggestion/);
});

test('inlineBody: unwraps a fenced suggestion the model wrapped by mistake', () => {
  const f: Finding = { file: 'src/a.ts', line: 4, severity: 'warning', note: 'x', suggestion: '```ts\nconst y = 1;\n```' };
  const body = inlineBody(f);
  assert.match(body, /```suggestion\nconst y = 1;\n```/);
});

test('renderSummaryComment: includes a walkthrough table when present', () => {
  const r: ReviewResult = { summary: 'Looks good.', findings: [], walkthrough: [{ file: 'src/a.ts', change: 'adds a guard' }] };
  const body = renderSummaryComment(r, 'claude-sonnet-5', [], { reReview: false, placedCount: 0 });
  assert.match(body, /Walkthrough \(1 file\)/);
  assert.match(body, /\| `src\/a\.ts` \| adds a guard \|/);
});

test('renderSummaryComment: no walkthrough section when absent', () => {
  const r: ReviewResult = { summary: 'ok', findings: [] };
  const body = renderSummaryComment(r, 'claude-sonnet-5', [], { reReview: false, placedCount: 0 });
  assert.doesNotMatch(body, /Walkthrough/);
});

test('parseLinkedIssues: pulls closing keywords, dedupes, ignores cross-repo', () => {
  assert.deepEqual(parseLinkedIssues('Fixes #12 and closes #12, resolves #7'), [12, 7]);
  assert.deepEqual(parseLinkedIssues('see owner/repo#99 for context'), []);
  assert.deepEqual(parseLinkedIssues('no refs here'), []);
});

test('parseLinkedIssues: caps runaway lists at 5', () => {
  const body = 'fixes #1 fixes #2 fixes #3 fixes #4 fixes #5 fixes #6 fixes #7';
  assert.equal(parseLinkedIssues(body).length, 5);
});
