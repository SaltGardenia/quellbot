/**
 * Reading a model's JSON reply: the repairs for the faults models make, and the
 * one strict retry when a reply is still unusable.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { askForJson, parseModelJson, repairJson } from '../src/features/shared/model-json.ts';
import type { EngineResult } from '../src/ports/index.ts';

const CRED = { kind: 'claude_oauth_token', secret: 'x' };

// The shape that cost a review in the AACR-Bench run (n8n #15057): a
// multi-line suggestion and a note written with raw newlines and a raw tab
// inside the JSON strings, which JSON.parse rejects as control characters.
const RAW_CONTROL_REPLY =
  '{"summary":"One warning.","walkthrough":[],"findings":[{"file":"packages/cli/src/workflow-runner.ts","line":42,"endLine":43,' +
  '"severity":"warning","note":"The timeout is never cleared.\nIf the run finishes first, the timer still fires.",' +
  '"suggestion":"if (timer) {\n\tclearTimeout(timer);\n}"}]}';

test('parseModelJson: escapes raw control characters inside strings (the failing reply)', () => {
  assert.throws(() => JSON.parse(RAW_CONTROL_REPLY), /control character|Bad control/i);
  const v = parseModelJson(RAW_CONTROL_REPLY) as { findings: Array<{ note: string; suggestion: string }> } | null;
  assert.ok(v);
  assert.equal(v.findings[0]!.note, 'The timeout is never cleared.\nIf the run finishes first, the timer still fires.');
  assert.equal(v.findings[0]!.suggestion, 'if (timer) {\n\tclearTimeout(timer);\n}');
});

test('parseModelJson: escapes other raw control characters as \\u escapes', () => {
  const v = parseModelJson('{"note":"bell\u0007 and nul\u0000 here"}');
  assert.deepEqual(v, { note: 'bell\u0007 and nul\u0000 here' });
});

test('parseModelJson: drops trailing commas in objects and arrays', () => {
  const v = parseModelJson('{"summary":"s","findings":[{"file":"a.ts","note":"n",},],}');
  assert.deepEqual(v, { summary: 's', findings: [{ file: 'a.ts', note: 'n' }] });
});

test('parseModelJson: a comma inside a string is never touched', () => {
  assert.deepEqual(parseModelJson('{"note":"call f(a, ]) here,}",}'), { note: 'call f(a, ]) here,}' });
});

test('parseModelJson: reads the object out of a code fence and surrounding prose', () => {
  const reply = 'Here is the review {as asked}:\n\n```json\n{"summary":"ok","findings":[]}\n```\nThanks.';
  assert.deepEqual(parseModelJson(reply), { summary: 'ok', findings: [] });
});

test('parseModelJson: skips a brace in leading prose when there is no fence', () => {
  assert.deepEqual(parseModelJson('I checked {a few things}. {"resolve":[1]}'), { resolve: [1] });
});

test("parseModelJson: an escape JSON does not define becomes literal text, \\' becomes a quote", () => {
  const v = parseModelJson(String.raw`{"note":"don\'t match \d+ here"}`);
  assert.deepEqual(v, { note: String.raw`don't match \d+ here` });
});

test('parseModelJson: valid JSON parses exactly as JSON.parse would', () => {
  const text = JSON.stringify({ note: 'tab\there, quote " and backslash \\ and \\n literal', n: [1, 2] });
  assert.deepEqual(parseModelJson(text), JSON.parse(text));
});

test('parseModelJson: null when there is no object to recover', () => {
  assert.equal(parseModelJson('no json at all'), null);
  assert.equal(parseModelJson('{"summary": "cut off mid'), null); // truncated: never closes
  assert.equal(parseModelJson('{"a": nope}'), null); // broken in a way we do not guess at
  assert.equal(parseModelJson('[1, 2, 3]'), null); // an array is not the object we asked for
});

test('repairJson: leaves well-formed JSON byte for byte', () => {
  const text = JSON.stringify({ a: 'x\ny\t"z"\\', b: [1, { c: null }], d: 'é' });
  assert.equal(repairJson(text), text);
});

/** A stub runner answering from a list, recording each user prompt. */
function scripted(replies: Array<EngineResult | null>) {
  const users: string[] = [];
  const run = async (_c: unknown, _m: string, _s: string, user: string): Promise<EngineResult | null> => {
    users.push(user);
    return replies[users.length - 1] ?? null;
  };
  return { run, users };
}

const acceptSummary = (v: Record<string, unknown>) => (typeof v['summary'] === 'string' ? (v['summary'] as string) : null);

test('askForJson: a repairable reply is used as is, with no second call', async () => {
  const { run, users } = scripted([
    { text: '{"summary":"line one\nline two",}', usage: { inputTokens: 10, outputTokens: 2 }, costUsd: 0.01 },
  ]);
  const a = await askForJson(run, CRED, 'm', 'sys', 'user', acceptSummary, 'test');
  assert.deepEqual(a, { value: 'line one\nline two', usage: { inputTokens: 10, outputTokens: 2 }, costUsd: 0.01 });
  assert.equal(users.length, 1);
});

test('askForJson: retries once, strictly, when the reply is unusable, and counts both calls', async () => {
  const { run, users } = scripted([
    { text: 'Sure, the review is below.', usage: { inputTokens: 10, outputTokens: 5 }, costUsd: 0.01 },
    { text: '{"summary":"ok"}', usage: { inputTokens: 12, outputTokens: 3 }, costUsd: 0.02 },
  ]);
  const a = await askForJson(run, CRED, 'm', 'sys', 'user', acceptSummary, 'test');
  assert.equal(a?.value, 'ok');
  assert.deepEqual(a?.usage, { inputTokens: 22, outputTokens: 8 });
  assert.equal(a?.costUsd, 0.03);
  assert.equal(users.length, 2);
  assert.ok(users[1]!.startsWith('user'), 'the retry repeats the original request');
  assert.match(users[1]!, /ONLY the JSON object/);
});

test('askForJson: retries when the object has the wrong shape', async () => {
  const { run, users } = scripted([{ text: '{"verdict":"ok"}' }, { text: '{"summary":"ok"}' }]);
  const a = await askForJson(run, CRED, 'm', 'sys', 'user', acceptSummary, 'test');
  assert.equal(a?.value, 'ok');
  assert.equal(users.length, 2);
});

test('askForJson: gives up after one retry', async () => {
  const { run, users } = scripted([{ text: 'prose' }, { text: 'more prose' }]);
  assert.equal(await askForJson(run, CRED, 'm', 'sys', 'user', acceptSummary, 'test'), null);
  assert.equal(users.length, 2);
});

test('askForJson: an unreachable model is not retried', async () => {
  const { run, users } = scripted([null]);
  assert.equal(await askForJson(run, CRED, 'm', 'sys', 'user', acceptSummary, 'test'), null);
  assert.equal(users.length, 1);
});
