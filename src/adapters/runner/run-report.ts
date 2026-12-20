/**
 * What a sandbox reports about its model run, read off the body it posts: the
 * CLI's cost, its token usage, and why it stopped early, if it did. A prompt
 * run sends it with its answer and a fix run with its files (see
 * `sandbox/entrypoint.sh`).
 *
 * The body comes from a runner, so it is untrusted. The cost is clamped
 * rather than dropped, so an unexpectedly large report still charges the
 * capped amount instead of nothing and a negative one cannot credit the
 * account; token counts must be whole and non-negative; and a problem counts
 * only when it is one quellbot knows.
 */
import type { RunProblem, SandboxReport } from '../../ports/index.ts';

/** The most one report may charge, in USD. */
const MAX_REPORTED_COST_USD = 100;

const PROBLEMS: ReadonlySet<string> = new Set<RunProblem>([
  'credential_invalid',
  'rate_limited',
  'budget_exceeded',
  'turn_limit',
  'timed_out',
]);

const count = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null);

/** The report fields of a posted body. Anything missing or malformed is left out. */
export function parseSandboxReport(body: Record<string, unknown>): SandboxReport {
  const cost = body['costUsd'];
  const usage = body['usage'] as { inputTokens?: unknown; outputTokens?: unknown } | null | undefined;
  const input = count(usage?.inputTokens);
  const output = count(usage?.outputTokens);
  const problem = body['problem'];
  return {
    ...(typeof cost === 'number' && Number.isFinite(cost) ? { costUsd: Math.min(MAX_REPORTED_COST_USD, Math.max(0, cost)) } : {}),
    ...(input !== null && output !== null ? { usage: { inputTokens: input, outputTokens: output } } : {}),
    ...(typeof problem === 'string' && PROBLEMS.has(problem) ? { problem: problem as RunProblem } : {}),
  };
}
