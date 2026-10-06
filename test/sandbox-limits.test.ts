/**
 * The runner's own limits and reports, from the sandbox entrypoint itself:
 * how it reads what a CLI run used and why it stopped out of the CLI's
 * output, and how its wall clock cuts a step off. The fixtures are real
 * outputs of the pinned Claude Code and Codex CLIs against a stand-in model
 * API (a turn limit, a spend limit, a 401, a 429, a clean run). Each report is
 * then read the way the control plane reads it, so the two sides agree.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseSandboxReport } from '../src/adapters/runner/run-report.ts';

const entrypoint = readFileSync(new URL('../sandbox/entrypoint.sh', import.meta.url), 'utf8');
const fn = (name: string): string => {
  const body = new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}$`, 'm').exec(entrypoint)?.[0];
  assert.ok(body, `no ${name}() in sandbox/entrypoint.sh`);
  return body;
};
const fixture = (name: string): string => fileURLToPath(new URL(`./fixtures/sandbox/${name}`, import.meta.url));

const has = (cmd: string): boolean => spawnSync('bash', ['-c', `command -v ${cmd}`], { stdio: 'ignore' }).status === 0;
const hasJq = has('jq');

/** Run one of the entrypoint's report functions on a CLI output and an exit status. */
function report(name: 'claude_report' | 'codex_report', file: string, rc: number): Record<string, unknown> {
  const out = execFileSync('bash', ['-c', `${fn(name)}\n${name} "$1" "$2"`, '_', file, String(rc)], { encoding: 'utf8' });
  return JSON.parse(out) as Record<string, unknown>;
}

test('sandbox report: a claude run tells its turn limit, its spend limit and a clean finish apart', { skip: !hasJq && 'needs jq' }, () => {
  assert.deepEqual(report('claude_report', fixture('claude-max-turns.json'), 1), {
    costUsd: 4.050000000000001,
    usage: { inputTokens: 600000, outputTokens: 150000 },
    problem: 'turn_limit',
  });
  assert.equal(report('claude_report', fixture('claude-max-budget.json'), 0).problem, 'budget_exceeded');
  // A clean run: no problem, and every prompt token counts, cached or not.
  assert.deepEqual(report('claude_report', fixture('claude-success.json'), 0), {
    costUsd: 0.0412,
    usage: { inputTokens: 13200, outputTokens: 340 },
    problem: null,
  });
});

test('sandbox report: a rejected credential and a rate limit are named, on both lanes', { skip: !hasJq && 'needs jq' }, () => {
  assert.equal(report('claude_report', fixture('claude-401.json'), 1).problem, 'credential_invalid');
  assert.equal(report('claude_report', fixture('claude-429.json'), 0).problem, 'rate_limited');
  assert.equal(report('codex_report', fixture('codex-401.jsonl'), 1).problem, 'credential_invalid');
  assert.equal(report('codex_report', fixture('codex-429.jsonl'), 1).problem, 'rate_limited');
});

test('sandbox report: a codex run reports its token usage, and skips lines that are not events', { skip: !hasJq && 'needs jq' }, () => {
  assert.deepEqual(report('codex_report', fixture('codex-success.jsonl'), 0), {
    costUsd: null,
    usage: { inputTokens: 24763, outputTokens: 122 },
    problem: null,
  });
});

test('sandbox report: a CLI cut off by the wall clock, with no output, is reported as timed out', { skip: !hasJq && 'needs jq' }, () => {
  for (const name of ['claude_report', 'codex_report'] as const) {
    assert.deepEqual(report(name, '/dev/null', 124), { costUsd: null, usage: null, problem: 'timed_out' });
    assert.deepEqual(report(name, '/dev/null', 1), { costUsd: null, usage: null, problem: null }, 'a crash is not a timeout');
  }
});

test('sandbox report: the control plane reads every report the entrypoint writes', { skip: !hasJq && 'needs jq' }, () => {
  assert.deepEqual(parseSandboxReport(report('claude_report', fixture('claude-max-turns.json'), 1)), {
    costUsd: 4.050000000000001,
    usage: { inputTokens: 600000, outputTokens: 150000 },
    problem: 'turn_limit',
  });
  assert.deepEqual(parseSandboxReport(report('codex_report', fixture('codex-401.jsonl'), 1)), { problem: 'credential_invalid' });
  assert.deepEqual(parseSandboxReport(report('claude_report', '/dev/null', 124)), { problem: 'timed_out' });
});

test('sandbox wall clock: a step that outlives TIME_LIMIT_S is cut off, less the reserve', {
  skip: !has('timeout') && 'needs GNU timeout',
}, () => {
  const started = Date.now();
  const r = spawnSync('bash', ['-c', `STARTED_AT="$(date +%s)"\n${fn('bounded')}\nbounded 1 sleep 20`], {
    env: { PATH: process.env['PATH'] ?? '', TIME_LIMIT_S: '3' },
  });
  assert.equal(r.status, 124);
  assert.ok(Date.now() - started < 10_000, 'it stopped near the limit, not after the step');
  // With no limit set, the step simply runs.
  assert.equal(
    spawnSync('bash', ['-c', `STARTED_AT="$(date +%s)"\n${fn('bounded')}\nbounded 1 true`], { env: { PATH: process.env['PATH'] ?? '' } })
      .status,
    0,
  );
});
