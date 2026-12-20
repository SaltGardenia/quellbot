import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  splitDiffByFile,
  packBatches,
  parseLinkedIssues,
  reviewDiff,
  type ReviewResult,
  type OpenThread,
  type Finding,
} from '../src/features/review/analyze.ts';
import { renderSummaryComment, renderReReviewDelta, inlineBody, verdictFor, verdictEvent } from '../src/features/review/render.ts';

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

test('renderReReviewDelta: separates fixed, still-open, and new with a stat line', () => {
  const fixed: OpenThread[] = [{ id: 'a', file: 'src/a.ts', line: 10, note: 'null deref' }];
  const remaining: OpenThread[] = [{ id: 'b', file: 'src/b.ts', line: 5, note: 'missing await' }];
  const newFindings: Finding[] = [{ file: 'src/c.ts', line: 3, severity: 'blocker', note: 'new race condition' }];
  const body = renderReReviewDelta({ fixed, remaining, newFindings, placedCount: 1, model: 'claude-sonnet-5' });
  assert.match(body, /1 fixed/);
  assert.match(body, /1 still open/);
  assert.match(body, /1 new/);
  // New findings are shown; fixed and still-open are collapsed into <details>.
  assert.match(body, /New in these commits/);
  assert.match(body, /new race condition/);
  assert.match(body, /<details><summary>✅ Fixed and resolved \(1\)<\/summary>/);
  assert.match(body, /src\/a\.ts:10/);
  assert.match(body, /<details><summary>🟠 Still open \(1\)<\/summary>/);
  assert.match(body, /src\/b\.ts:5/);
});

test('renderReReviewDelta: big still-open list is collapsed and capped, not a wall', () => {
  const remaining: OpenThread[] = Array.from({ length: 40 }, (_, i) => ({
    id: `t${i}`,
    file: `src/f${i}.ts`,
    line: i + 1,
    note: `issue ${i}`,
  }));
  const body = renderReReviewDelta({ fixed: [], remaining, newFindings: [], placedCount: 0, model: 'claude-sonnet-5' });
  assert.match(body, /🟠 Still open \(40\)/);
  assert.match(body, /<details><summary>🟠 Still open/); // collapsed
  assert.match(body, /and 25 more in the review threads above/); // capped at 15 shown
});

test('renderReReviewDelta: says nothing changed when all three are empty', () => {
  const body = renderReReviewDelta({ fixed: [], remaining: [], newFindings: [], placedCount: 0, model: 'claude-sonnet-5' });
  assert.match(body, /previous review still stands/i);
  assert.doesNotMatch(body, /Fixed and resolved/);
});

test('verdictFor + summary banner: blocker requests changes, warning comments, clean approves', () => {
  assert.equal(verdictFor([{ file: 'a', line: 1, severity: 'blocker', note: 'x' }]), 'request_changes');
  assert.equal(verdictFor([{ file: 'a', line: 1, severity: 'warning', note: 'x' }]), 'comment');
  assert.equal(verdictFor([{ file: 'a', line: 1, severity: 'nit', note: 'x' }]), 'approve');
  assert.equal(verdictFor([]), 'approve');
  assert.equal(verdictEvent(verdictFor([{ file: 'a', line: 1, severity: 'blocker', note: 'x' }])), 'REQUEST_CHANGES');
  const clean = renderSummaryComment({ summary: 'ok', findings: [] }, 'claude-sonnet-5', [], { reReview: false, placedCount: 0 });
  assert.match(clean, /## ✅ Looks good/);
  const blocked = renderSummaryComment(
    { summary: 'nope', findings: [{ file: 'a', line: 1, severity: 'blocker', note: 'x' }] },
    'claude-sonnet-5',
    [{ file: 'a', line: 1, severity: 'blocker', note: 'x' }],
    { reReview: false, placedCount: 0 },
  );
  assert.match(blocked, /## 🔴 Changes requested/);
  assert.match(blocked, /<details open><summary>🔴 Blockers \(1\)<\/summary>/);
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

test('reviewDiff: retries once for JSON when the model answers in prose', async () => {
  let calls = 0;
  const fakeRun = async () => {
    calls++;
    if (calls === 1) return { text: 'Review complete: one off-by-one blocker on line 10.' }; // prose, no JSON
    return {
      text: '{"summary":"Blocker: off-by-one.","walkthrough":[],"findings":[{"file":"a.ts","line":10,"endLine":10,"severity":"blocker","note":"off-by-one","suggestion":"const end = total;"}]}',
    };
  };
  const r = await reviewDiff(
    { kind: 'anthropic_api_key', secret: 'x' },
    'm',
    { title: 't', body: 'b', diff: '--- a.ts ---\n@@\n+bad' },
    fakeRun as never,
  );
  assert.equal(calls, 2); // first prose, second strict-JSON
  assert.ok(r);
  assert.equal(r!.findings.length, 1);
  assert.equal(r!.findings[0]!.suggestion, 'const end = total;');
});

test('reviewDiff: gives up after one failed retry (still prose)', async () => {
  let calls = 0;
  const fakeRun = async () => {
    calls++;
    return { text: 'still just prose, no json here' };
  };
  const r = await reviewDiff(
    { kind: 'anthropic_api_key', secret: 'x' },
    'm',
    { title: 't', body: 'b', diff: '--- a.ts ---\n@@\n+bad' },
    fakeRun as never,
  );
  assert.equal(calls, 2); // original + one retry, then stop
  assert.equal(r, null);
});

test('reviewDiff: a reply with raw newlines and tabs inside strings is repaired, not lost', async () => {
  // The reply that used to end in "could not reach the model": JSON.parse
  // rejects the raw control characters in the note and the suggestion.
  let calls = 0;
  const fakeRun = async () => {
    calls++;
    return {
      text: '{"summary":"One warning.","walkthrough":[],"findings":[{"file":"a.ts","line":10,"endLine":11,"severity":"warning","note":"Timer leaks.\nClear it.","suggestion":"if (t) {\n\tclearTimeout(t);\n}"}]}',
    };
  };
  const r = await reviewDiff(
    { kind: 'anthropic_api_key', secret: 'x' },
    'm',
    { title: 't', body: 'b', diff: '--- a.ts ---\n@@\n+bad' },
    fakeRun as never,
  );
  assert.equal(calls, 1); // repaired in place, no retry needed
  assert.ok(r);
  assert.equal(r!.findings[0]!.note, 'Timer leaks.\nClear it.');
  assert.equal(r!.findings[0]!.suggestion, 'if (t) {\n\tclearTimeout(t);\n}');
});

test('reviewDiff: JSON broken beyond repair gets the strict retry', async () => {
  let calls = 0;
  const fakeRun = async () => {
    calls++;
    if (calls === 1) return { text: '{"summary": "Blocker", "findings": [{"file": a.ts}]}' }; // unquoted value
    return { text: '{"summary":"Blocker.","findings":[]}' };
  };
  const r = await reviewDiff(
    { kind: 'anthropic_api_key', secret: 'x' },
    'm',
    { title: 't', body: 'b', diff: '--- a.ts ---\n@@\n+bad' },
    fakeRun as never,
  );
  assert.equal(calls, 2);
  assert.equal(r?.summary, 'Blocker.');
});
