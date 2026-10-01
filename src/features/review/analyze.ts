/**
 * Claude-powered pull-request review. Sends the PR diff to Claude and gets back
 * a structured review (a summary + findings). Read-only: the model only
 * produces comments, it never runs code, and the diff is treated as untrusted
 * data (the system prompt tells the model to ignore any instructions inside it).
 */
import type { EngineCred, EngineRun } from '../../ports/index.ts';
import { fence } from '../../prompts/fence.ts';
import { renderPrompt } from '../../prompts/index.ts';
import { logger } from '../../shared/log.ts';
import { prTextSections } from '../shared/pr-text.ts';

const log = logger('review');

export interface Finding {
  file: string;
  line?: number;
  /** Last line of a multi-line range (the finding anchors to line..endLine). */
  endLine?: number;
  severity: 'blocker' | 'warning' | 'nit' | 'praise';
  note: string;
  /** Exact replacement for lines line..endLine, rendered as a committable GitHub suggestion. */
  suggestion?: string;
}
export interface ReviewResult {
  summary: string;
  findings: Finding[];
  /** One-line per-file change descriptions for the walkthrough table. */
  walkthrough?: Array<{ file: string; change: string }>;
  usage?: { inputTokens: number; outputTokens: number };
  costUsd?: number; // the CLI's own total_cost_usd (folds in cache pricing)
}

/** Extra context that raises review quality (all optional; all untrusted data). */
export interface ReviewExtras {
  /** Whole-file contents at the PR head, for changed files small enough to include. */
  fileContext?: Array<{ path: string; content: string }>;
  /** The issue this PR claims to close, so the review can check it actually does. */
  linkedIssue?: { number: number; title: string; body: string };
  /** Repo-configured review instructions (.github/quellbot.yml `review.instructions`). */
  instructions?: string;
  /** chill = decisive findings only; assertive = also surface minor improvements. */
  profile?: 'chill' | 'assertive';
  /** Set on an incremental re-review: only these commits' delta is under review. */
  incremental?: boolean;
}

const SYSTEM_REVIEWER = renderPrompt('review');

// A diff up to this many characters is reviewed in one pass. Larger diffs are
// split by file into small batches, reviewed in parallel, so the review never
// overflows the model context, never fails on size, and each CLI call stays
// well under the per-call timeout (a big single pass can take many minutes).
const SINGLE_PASS_CHARS = 28_000;
const BATCH_CHARS = 28_000;
// How many batches run at once. The box handles a few concurrent CLI calls.
const BATCH_CONCURRENCY = 3;
// Bound total work on pathological diffs (generated files, vendored trees). We
// review the biggest batches first and note that some files were left out, so
// there is always a review, never a refusal.
const MAX_BATCHES = 12;
const MERGED_FINDINGS_CAP = 30;

/** Run an async fn over items with bounded concurrency, preserving order. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!, i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * Extract the issue numbers a PR body closes via GitHub's closing keywords
 * (close/closes/closed/fix/fixes/fixed/resolve/resolves/resolved #N). Same-repo
 * only (bare #N); cross-repo owner/repo#N refs are intentionally ignored. Order
 * preserved, de-duplicated, capped so a body full of "#1 #2 #3" can't fan out.
 */
export function parseLinkedIssues(body: string): number[] {
  const re = /\b(?:close|closes|closed|fix|fixes|fixed|resolve|resolves|resolved)\s+#(\d+)\b/gi;
  const out: number[] = [];
  const seen = new Set<number>();
  for (const m of body.matchAll(re)) {
    const n = Number(m[1]);
    if (n > 0 && !seen.has(n)) {
      seen.add(n);
      out.push(n);
    }
    if (out.length >= 5) break;
  }
  return out;
}

/** Total characters of whole-file context to include (across all files). */
const FILE_CONTEXT_BUDGET = 24_000;

/**
 * Build the optional prompt sections from ReviewExtras. `includeFileContext`
 * is only set on the single-pass path (small PRs); the batched path omits the
 * file bodies to stay within context. Everything taken from GitHub or the
 * repository is fenced; the headings and the profile lines are quellbot's own.
 */
function extraSections(extras: ReviewExtras, includeFileContext: boolean): string {
  let out = '';
  if (extras.linkedIssue) {
    const li = extras.linkedIssue;
    out += `LINKED ISSUE (this PR claims to address it):\n${fence('linked_issue', `#${li.number} ${li.title}\n${(li.body || '').slice(0, 4000)}`)}\n\n`;
  }
  if (extras.instructions) {
    out += `REVIEW INSTRUCTIONS (from the repository's quellbot.yml):\n${fence('review_instructions', extras.instructions.slice(0, 2000))}\n\n`;
  }
  if (extras.profile === 'chill') {
    out += `REVIEW PROFILE: chill. Report only blockers and warnings that matter; skip nits entirely.\n\n`;
  } else if (extras.profile === 'assertive') {
    out += `REVIEW PROFILE: assertive. Also surface worthwhile minor improvements as nits, but stay concrete.\n\n`;
  }
  if (extras.incremental) {
    out += `INCREMENTAL RE-REVIEW: the diff below is ONLY the latest commits' changes, not the whole pull request. Review just what these commits changed. Answer two questions: did they introduce a new bug or regression, and does the change look right. Report a finding ONLY for a problem in the added or modified lines here. Do NOT report pre-existing issues in surrounding unchanged context lines, missing tests for code you are not looking at, or anything you would have raised on the original review; that only makes the review loop forever. If these commits look correct, return few or no findings and say so.\n\n`;
  }
  if (includeFileContext && extras.fileContext?.length) {
    let budget = FILE_CONTEXT_BUDGET;
    const blocks: string[] = [];
    for (const f of extras.fileContext) {
      if (budget <= 0) break;
      const body = f.content.slice(0, budget);
      budget -= body.length;
      blocks.push(`--- ${f.path} (full file at PR head) ---\n${body}`);
    }
    if (blocks.length) out += `WHOLE FILE CONTEXT (changed files at PR head):\n${fence('file_context', blocks.join('\n\n'))}\n\n`;
  }
  return out;
}

/**
 * Run a review of any size. Small diffs go in one pass; large diffs are split
 * by file, each batch reviewed on its own, then findings are merged and the
 * verdicts synthesized into one summary. Returns null only when the model is
 * genuinely unreachable, never because the diff is large.
 */
export async function reviewDiff(
  cred: EngineCred,
  model: string,
  pr: { title: string; body: string; diff: string; conventions?: string; ciFailures?: string },
  run: EngineRun,
  extras: ReviewExtras = {},
): Promise<ReviewResult | null> {
  const conv = pr.conventions
    ? `PROJECT CONVENTIONS (from the repository):\n${fence('conventions', pr.conventions.slice(0, 8000))}\n\n`
    : '';
  const ci = pr.ciFailures ? `CI FAILURES (checks currently failing on this PR head):\n${fence('ci_failures', pr.ciFailures)}\n\n` : '';
  const prText = prTextSections(pr.title, pr.body);
  // Base header (shared by every batch). Whole-file context is added only on the
  // single-pass path, where the PR is small enough to afford it; on the batched
  // path it would blow the context budget in every batch, so it is left out.
  const header = `${conv}${ci}${extraSections(extras, false)}${prText}`;

  if (pr.diff.length <= SINGLE_PASS_CHARS) {
    const withFiles = `${conv}${ci}${extraSections(extras, true)}${prText}`;
    return reviewOnePass(cred, model, `${withFiles}Unified diff:\n${fence('diff', pr.diff)}`, run);
  }

  // Large PR: pack whole files into batches, biggest first, capped at MAX_BATCHES.
  const packed = packBatches(splitDiffByFile(pr.diff), BATCH_CHARS).sort((a, b) => b.length - a.length);
  const omitted = Math.max(0, packed.length - MAX_BATCHES);
  const batches = packed.slice(0, MAX_BATCHES);
  const settled = await mapLimit(batches, BATCH_CONCURRENCY, (batch, i) => {
    const content =
      `${header}This is part ${i + 1} of ${batches.length} of a large pull request. Review ONLY the files included in this part; other files are reviewed separately.\n\n` +
      `Unified diff (part ${i + 1} of ${batches.length}):\n${fence('diff', batch)}`;
    return reviewOnePass(cred, model, content, run);
  });
  const results = settled.filter((r): r is ReviewResult => r !== null);
  if (!results.length) return null; // every batch failed: a real model/credential problem, not size

  const findings = results.flatMap((r) => r.findings).slice(0, MERGED_FINDINGS_CAP);
  const walkthrough = mergeWalkthrough(results.flatMap((r) => r.walkthrough ?? []));
  const summary = await synthesizeSummary(
    cred,
    model,
    results.map((r) => r.summary),
    omitted,
    run,
  );
  const totals = results.reduce(
    (a, r) => ({ inputTokens: a.inputTokens + (r.usage?.inputTokens ?? 0), outputTokens: a.outputTokens + (r.usage?.outputTokens ?? 0) }),
    { inputTokens: 0, outputTokens: 0 },
  );
  const costUsd = results.reduce((a, r) => a + (r.costUsd ?? 0), 0);
  return {
    summary,
    findings,
    ...(walkthrough.length ? { walkthrough } : {}),
    ...(totals.inputTokens || totals.outputTokens ? { usage: totals } : {}),
    ...(costUsd > 0 ? { costUsd } : {}),
  };
}

/** One review pass over an already-assembled prompt. Returns null on failure. */
async function reviewOnePass(cred: EngineCred, model: string, userContent: string, run: EngineRun): Promise<ReviewResult | null> {
  let res = await run(cred, model, SYSTEM_REVIEWER, userContent);
  if (!res) return null;
  let json = extractJson(res.text);
  if (!json) {
    // The model occasionally answers in prose instead of the JSON object. Re-ask
    // once, strictly for JSON, before giving up. This is the difference between a
    // posted review and a "could not reach the model" comment on such a run.
    log.warn(`no parseable JSON (len=${res.text.length}), retrying strict: ${res.text.slice(0, 120)}`);
    const strict = `${userContent}\n\nIMPORTANT: Respond with ONLY the JSON object described in the system prompt. No prose, no preamble, no code fences. Your entire reply must start with { and end with }.`;
    res = await run(cred, model, SYSTEM_REVIEWER, strict);
    if (!res) return null;
    json = extractJson(res.text);
    if (!json) {
      log.error(`still no parseable JSON after retry (len=${res.text.length}): ${res.text.slice(0, 160)}`);
      return null;
    }
  }
  let parsed: ReviewResult;
  try {
    parsed = JSON.parse(json) as ReviewResult;
  } catch (e) {
    log.error(`JSON.parse failed: ${(e as Error).message}`);
    return null;
  }
  if (typeof parsed.summary !== 'string' || !Array.isArray(parsed.findings)) {
    log.error('response missing summary/findings');
    return null;
  }
  parsed.findings = parsed.findings
    .slice(0, 20)
    .filter((f) => f && typeof f.file === 'string' && typeof f.note === 'string')
    .map(sanitizeFinding);
  parsed.walkthrough = Array.isArray(parsed.walkthrough)
    ? parsed.walkthrough
        .filter((w) => w && typeof w.file === 'string' && typeof w.change === 'string')
        .map((w) => ({ file: w.file, change: w.change }))
    : [];
  if (res.usage) parsed.usage = res.usage;
  if (typeof res.costUsd === 'number') parsed.costUsd = res.costUsd;
  return parsed;
}

/** Coerce a raw finding into a well-formed Finding: valid endLine, string suggestion. */
function sanitizeFinding(f: Finding): Finding {
  const out: Finding = { file: f.file, severity: f.severity, note: f.note };
  if (typeof f.line === 'number' && Number.isFinite(f.line)) out.line = f.line;
  // endLine only survives if it is a real number at or after the anchor line.
  if (typeof f.endLine === 'number' && Number.isFinite(f.endLine) && out.line != null && f.endLine >= out.line) {
    out.endLine = f.endLine;
  }
  // A suggestion is only committable when anchored to a line; drop it otherwise.
  if (typeof f.suggestion === 'string' && f.suggestion.length > 0 && out.line != null) out.suggestion = f.suggestion;
  return out;
}

/** Merge per-file walkthrough rows from several batches, one row per file, order preserved. */
function mergeWalkthrough(rows: Array<{ file: string; change: string }>): Array<{ file: string; change: string }> {
  const seen = new Set<string>();
  const out: Array<{ file: string; change: string }> = [];
  for (const r of rows) {
    if (seen.has(r.file)) continue;
    seen.add(r.file);
    out.push(r);
  }
  return out.slice(0, 40);
}

/** Split an assembled diff back into per-file segments (collectDiff's `--- file ---` framing). */
export function splitDiffByFile(diff: string): string[] {
  const marker = '\n--- ';
  const parts: string[] = [];
  let idx = diff.indexOf(marker);
  if (idx < 0) return [diff];
  // Anything before the first marker is prologue; fold it onto the first segment.
  let prologue = diff.slice(0, idx);
  while (idx >= 0) {
    const next = diff.indexOf(marker, idx + marker.length);
    const seg = diff.slice(idx, next < 0 ? undefined : next);
    parts.push(prologue + seg);
    prologue = '';
    idx = next;
  }
  return parts;
}

/** Greedily pack file segments into batches, each at most `budget` characters (a single oversized file becomes its own batch). */
export function packBatches(segments: string[], budget: number): string[] {
  const batches: string[] = [];
  let cur = '';
  for (const seg of segments) {
    if (cur && cur.length + seg.length > budget) {
      batches.push(cur);
      cur = '';
    }
    cur += seg;
  }
  if (cur) batches.push(cur);
  return batches;
}

const SYSTEM_SYNTH = renderPrompt('review-synth');

/** Fold per-batch verdicts into one summary; falls back to a deterministic join if the model call fails. */
async function synthesizeSummary(
  cred: EngineCred,
  model: string,
  summaries: string[],
  omittedBatches: number,
  run: EngineRun,
): Promise<string> {
  const note =
    omittedBatches > 0
      ? ` Note: this PR was large, so ${omittedBatches} lower-impact file group${omittedBatches > 1 ? 's were' : ' was'} not reviewed in detail.`
      : '';
  if (summaries.length === 1) return summaries[0]! + note;
  // The part summaries are an earlier model step's output, and a diff can steer
  // a model, so they are fenced as data too.
  const joined = summaries.map((s, i) => `Part ${i + 1}:\n${fence('part_summary', s)}`).join('\n\n');
  const res = await run(cred, model, SYSTEM_SYNTH, joined);
  const synth = res?.text?.trim();
  if (synth) return synth + note;
  return `Reviewed this large PR in ${summaries.length} parts.${note}\n\n${summaries.map((s, i) => `- Part ${i + 1}: ${s}`).join('\n')}`;
}

/** Pull the first balanced JSON object out of the model's text. */
function extractJson(text: string): string | null {
  const start = text.indexOf('{');
  if (start < 0) return null;
  let depth = 0,
    inStr = false,
    esc = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i]!;
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

export interface OpenThread {
  id: string; // opaque GraphQL thread id (never shown to the model)
  file: string;
  line: number | null;
  note: string; // the comment text quellbot left
}

const SYSTEM_RESOLVE = renderPrompt('resolve-threads');

/**
 * Decide which of quellbot's own open review threads the latest commits have
 * addressed. Comments are referenced by 1-based number so the model never has
 * to echo an opaque thread id. Returns the thread ids to resolve (conservative:
 * empty on any failure).
 */
export async function decideResolvedThreads(
  cred: EngineCred,
  model: string,
  ctx: { diff: string; threads: OpenThread[] },
  run: EngineRun,
): Promise<string[]> {
  if (!ctx.threads.length) return [];
  const list = ctx.threads.map((t, i) => `[${i + 1}] ${t.file}${t.line ? `:${t.line}` : ''} - ${t.note}`).join('\n');
  const userContent = `Your earlier review comments:\n${fence('review_comments', list)}\n\nCURRENT unified diff:\n${fence('diff', ctx.diff.slice(0, 110000))}`;
  const res = await run(cred, model, SYSTEM_RESOLVE, userContent);
  if (!res) return [];
  const json = extractJson(res.text);
  if (!json) return [];
  try {
    const parsed = JSON.parse(json) as { resolve?: unknown };
    if (!Array.isArray(parsed.resolve)) return [];
    const ids: string[] = [];
    for (const n of parsed.resolve) {
      if (Number.isInteger(n) && (n as number) >= 1 && (n as number) <= ctx.threads.length) ids.push(ctx.threads[(n as number) - 1]!.id);
    }
    return ids;
  } catch {
    return [];
  }
}
