/**
 * Orchestration coverage for the every-PR review path, exercised through the
 * injected-runner seam (the trailing `run` param) so no real `claude` spawns.
 * The security-relevant assertion is Invariant 9: decideResolvedThreads must
 * only ever return thread ids quellbot actually offered, mapping the model's
 * 1-based indices, and must fail closed ([]) on anything malformed.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reviewDiff, decideResolvedThreads, type OpenThread } from '../src/features/review/analyze.ts';
import type { EngineResult as CliResult } from '../src/ports/index.ts';

const CRED = { kind: 'claude_oauth_token' as const, secret: 'x' };
const MODEL = 'claude-sonnet-5';

/** Build a stub `run` that answers from a callback and records its calls. */
function stubRun(reply: (systemPrompt: string, userPrompt: string) => CliResult | null) {
  const calls: Array<{ system: string; user: string }> = [];
  const run = async (_cred: unknown, _model: string, systemPrompt: string, userPrompt: string): Promise<CliResult | null> => {
    calls.push({ system: systemPrompt, user: userPrompt });
    return reply(systemPrompt, userPrompt);
  };
  return { run, calls };
}

function threads(n: number): OpenThread[] {
  return Array.from({ length: n }, (_, i) => ({ id: `id${i + 1}`, file: `src/f${i + 1}.ts`, line: i + 1, note: `note ${i + 1}` }));
}

// collectDiff frames each file as "\n--- <file> (...) ---\n<patch>\n".
function frame(file: string, patch: string): string {
  return `\n--- ${file} (modified, +1 -0) ---\n${patch}\n`;
}

test('decideResolvedThreads: maps in-range 1-based indices to the exact offered ids', async () => {
  const { run } = stubRun(() => ({ text: JSON.stringify({ resolve: [1, 3] }) }));
  const ids = await decideResolvedThreads(CRED, MODEL, { diff: 'd', threads: threads(3) }, run);
  assert.deepEqual(ids, ['id1', 'id3']);
});

test('decideResolvedThreads: drops out-of-range, non-integer, and duplicate indices (Invariant 9)', async () => {
  const offered = threads(3);
  const offeredIds = new Set(offered.map((t) => t.id));
  const { run } = stubRun(() => ({ text: JSON.stringify({ resolve: [0, 4, 2.5, 'x', 2, 2] }) }));
  const ids = await decideResolvedThreads(CRED, MODEL, { diff: 'd', threads: offered }, run);
  // Only the valid index (2 -> id2) survives; nothing outside the offered set.
  assert.deepEqual([...new Set(ids)], ['id2']);
  assert.ok(ids.every((id) => offeredIds.has(id)));
});

test('decideResolvedThreads: malformed JSON fails closed to []', async () => {
  const { run } = stubRun(() => ({ text: 'not json, no braces at all' }));
  const ids = await decideResolvedThreads(CRED, MODEL, { diff: 'd', threads: threads(2) }, run);
  assert.deepEqual(ids, []);
});

test('decideResolvedThreads: a reply with a trailing comma is repaired', async () => {
  const { run, calls } = stubRun(() => ({ text: '{"resolve": [2,],}' }));
  const ids = await decideResolvedThreads(CRED, MODEL, { diff: 'd', threads: threads(2) }, run);
  assert.deepEqual(ids, ['id2']);
  assert.equal(calls.length, 1);
});

test('decideResolvedThreads: an unusable reply is re-asked once, strictly, before failing closed', async () => {
  const { run, calls } = stubRun((_s, user) => ({
    text: user.includes('ONLY the JSON object') ? '{"resolve":[1]}' : 'I would resolve the first one.',
  }));
  const ids = await decideResolvedThreads(CRED, MODEL, { diff: 'd', threads: threads(2) }, run);
  assert.deepEqual(ids, ['id1']);
  assert.equal(calls.length, 2);
});

test('decideResolvedThreads: no threads returns [] without calling the model', async () => {
  const { run, calls } = stubRun(() => ({ text: JSON.stringify({ resolve: [1] }) }));
  const ids = await decideResolvedThreads(CRED, MODEL, { diff: 'd', threads: [] }, run);
  assert.deepEqual(ids, []);
  assert.equal(calls.length, 0);
});

test('reviewDiff: a small diff takes a single pass and passes summary/findings through', async () => {
  const { run, calls } = stubRun(() => ({
    text: JSON.stringify({ summary: 'Looks good, one warning.', findings: [{ file: 'a.ts', line: 1, severity: 'warning', note: 'n' }] }),
    usage: { inputTokens: 10, outputTokens: 5 },
    costUsd: 0.25,
  }));
  const result = await reviewDiff(CRED, MODEL, { title: 't', body: 'b', diff: frame('a.ts', '+x') }, run);
  assert.ok(result);
  assert.equal(calls.length, 1); // single pass, no synthesis call
  assert.equal(result!.summary, 'Looks good, one warning.');
  assert.equal(result!.findings.length, 1);
  assert.equal(result!.findings[0]!.file, 'a.ts');
});

test('reviewDiff: a large multi-file diff chunks, merges findings, and sums usage/cost', async () => {
  // Four files, each big enough that every file becomes its own batch.
  const bigPatch = '+' + 'x'.repeat(15000);
  const diff = frame('a.ts', bigPatch) + frame('b.ts', bigPatch) + frame('c.ts', bigPatch) + frame('d.ts', bigPatch);
  const { run, calls } = stubRun((system) => {
    if (system.includes('merging several partial reviews')) return { text: 'Merged verdict across parts.' };
    return {
      text: JSON.stringify({
        summary: 'part ok',
        findings: [
          { file: 'x.ts', line: 1, severity: 'nit', note: 'n' },
          { file: 'y.ts', line: 2, severity: 'warning', note: 'm' },
        ],
      }),
      usage: { inputTokens: 10, outputTokens: 5 },
      costUsd: 0.25,
    };
  });
  const result = await reviewDiff(CRED, MODEL, { title: 't', body: 'b', diff }, run);
  assert.ok(result);
  // 4 batch calls + 1 synthesis call.
  assert.equal(calls.length, 5);
  assert.equal(result!.findings.length, 8); // 4 batches * 2 findings, under the cap
  assert.equal(result!.usage!.inputTokens, 40);
  assert.equal(result!.usage!.outputTokens, 20);
  assert.equal(result!.costUsd, 1); // 4 * 0.25
  assert.match(result!.summary, /Merged verdict/);
});

test('reviewDiff: returns null only when every batch fails, never because of size', async () => {
  const bigPatch = '+' + 'x'.repeat(15000);
  const diff = frame('a.ts', bigPatch) + frame('b.ts', bigPatch) + frame('c.ts', bigPatch);
  const { run } = stubRun(() => null); // model genuinely unreachable on every batch
  const result = await reviewDiff(CRED, MODEL, { title: 't', body: 'b', diff }, run);
  assert.equal(result, null);
});
