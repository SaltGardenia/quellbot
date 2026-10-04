/**
 * Benchmark quellbot's PR reviewer on AACR-Bench (Alibaba, 200 real PRs, 10
 * languages, 1,505 expert-verified review comments).
 *
 *   node scripts/bench/aacr.ts [options]
 *
 * For each sampled PR it rebuilds what quellbot's reviewer would see in
 * production (the PR title and body, the diff in the same framing, the linked
 * issue, the repository's AGENTS.md or CLAUDE.md, and whole-file context for
 * small PRs), runs the real `reviewDiff` with the real prompts, and scores the
 * findings with the benchmark's own matching rules (see aacr-score.ts).
 * Before scoring, each finding's position is checked against the diff exactly
 * as it is before posting (positions.ts): kept, snapped to the line it quotes,
 * or turned into a file-level note.
 *
 * The model runs through the local `claude` CLI with the same flags the
 * sandbox uses for a review, so it bills whatever account `claude` is signed
 * in to. This is a local developer tool: it never touches the control plane.
 *
 * Options:
 *   --sample N          PRs to review, stratified across languages (default 20)
 *   --seed N            sampling seed (default 1)
 *   --prs a,b           review exactly these PR URLs instead of a sample
 *   --model ID          reviewer model (default: the default Claude tier)
 *   --judge-model ID    model for the semantic judge (default: the default Claude tier)
 *   --concurrency N     PRs reviewed at once (default 2)
 *   --line-k N          line tolerance for a location match (default 1, as upstream)
 *   --out DIR           results directory (default: a temp dir named after the model)
 *   --data FILE         AACR-Bench dataset.json (default: downloaded from Hugging Face)
 *   --score-only        skip reviewing; rescore the results already in --out
 *   --raw-positions     score the findings at the lines the model gave, before
 *                       the position check (to separate its effect from the run's)
 *
 * Reading GitHub needs a token for the rate limit: GITHUB_TOKEN, or `gh auth token`.
 * Results are resumable: a PR with a result file in --out is not reviewed again.
 */
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reviewDiff, type Finding, type ReviewExtras } from '../../src/features/review/analyze.ts';
import { collectDiff } from '../../src/features/shared/diff.ts';
import { buildReviewExtras } from '../../src/features/review/context.ts';
import { diffHunks, placeFindings, type PlacementStats } from '../../src/features/review/positions.ts';
import { DEFAULT_CONFIG } from '../../src/config/schema.ts';
import { loadConventions } from '../../src/features/shared/conventions.ts';
import { defaultModel, modelDefaultsFrom } from '../../src/lanes/model-catalog.ts';
import type { EngineRun } from '../../src/ports/index.ts';
import { judgePrompt, judgeSaysMatch, matchComments, summarize, type BenchComment, type ScoredReference } from './aacr-score.ts';

const DATASET_URL = 'https://huggingface.co/datasets/Alibaba-Aone/aacr-bench/resolve/main/dataset.json';

// ---------------------------------------------------------------- arguments

const argv = process.argv.slice(2);
function flag(name: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
}
const has = (name: string): boolean => argv.includes(`--${name}`);

const model = flag('model') ?? defaultModel('claude', modelDefaultsFrom({}));
const judgeModel = flag('judge-model') ?? defaultModel('claude', modelDefaultsFrom({}));
const sampleSize = Number(flag('sample') ?? 20);
const seed = Number(flag('seed') ?? 1);
const concurrency = Number(flag('concurrency') ?? 2);
const lineK = Number(flag('line-k') ?? 1);
const outDir = flag('out') ?? join(tmpdir(), 'quellbot-aacr', model);
const scoreOnly = has('score-only');
const rawPositions = has('raw-positions');
mkdirSync(outDir, { recursive: true });

// ---------------------------------------------------------------- dataset

/** One row of the Hugging Face dataset: a review comment on a PR. */
interface Row {
  project_main_language: string;
  pr_url: string;
  pr_source_commit: string;
  pr_target_commit: string;
  pr_change_line_count: number;
  note: string;
  path: string;
  side: 'left' | 'right';
  from_line: number | null;
  to_line: number | null;
  category: string;
  context: string;
  label: number;
}

interface BenchPr {
  url: string;
  repo: string;
  number: number;
  language: string;
  base: string;
  head: string;
  changedLines: number;
  /** The expert-verified comments (label 1): the ground truth. */
  references: Array<BenchComment & { category: string; context: string }>;
}

async function loadDataset(): Promise<BenchPr[]> {
  let file = flag('data');
  if (!file) {
    const cache = join(tmpdir(), 'quellbot-aacr');
    mkdirSync(cache, { recursive: true });
    file = join(cache, 'dataset.json');
    if (!existsSync(file)) {
      console.log(`downloading ${DATASET_URL}`);
      const res = await fetch(DATASET_URL);
      if (!res.ok) throw new Error(`dataset download failed: HTTP ${res.status}`);
      writeFileSync(file, await res.text());
    }
  }
  const rows = JSON.parse(readFileSync(file, 'utf8')) as Row[];
  const prs = new Map<string, BenchPr>();
  for (const r of rows) {
    let pr = prs.get(r.pr_url);
    if (!pr) {
      const m = r.pr_url.match(/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/);
      if (!m) continue;
      pr = {
        url: r.pr_url,
        repo: m[1]!,
        number: Number(m[2]),
        language: r.project_main_language,
        base: r.pr_source_commit,
        head: r.pr_target_commit,
        changedLines: r.pr_change_line_count,
        references: [],
      };
      prs.set(r.pr_url, pr);
    }
    if (r.label === 1 && r.note?.trim() && r.path) {
      pr.references.push({
        note: r.note.trim(),
        path: r.path.trim(),
        side: r.side ?? null,
        fromLine: r.from_line,
        toLine: r.to_line,
        category: r.category,
        context: r.context,
      });
    }
  }
  return [...prs.values()].sort((a, b) => a.url.localeCompare(b.url));
}

/** A small seeded PRNG, so a sample is reproducible from its seed. */
function mulberry32(a: number): () => number {
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Shuffle each language's PRs, then deal them out round-robin across languages. */
function stratifiedSample(prs: BenchPr[], n: number, s: number): BenchPr[] {
  const rand = mulberry32(s);
  const byLang = new Map<string, BenchPr[]>();
  for (const p of prs) (byLang.get(p.language) ?? byLang.set(p.language, []).get(p.language)!).push(p);
  const pools = [...byLang.keys()].sort().map((k) => {
    const pool = [...byLang.get(k)!];
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [pool[i], pool[j]] = [pool[j]!, pool[i]!];
    }
    return pool;
  });
  const out: BenchPr[] = [];
  while (out.length < n && pools.some((p) => p.length)) {
    for (const pool of pools) if (out.length < n && pool.length) out.push(pool.shift()!);
  }
  return out;
}

// ---------------------------------------------------------------- GitHub (read only)

let ghToken = process.env['GITHUB_TOKEN'] ?? '';
if (!ghToken) {
  try {
    ghToken = execFileSync('gh', ['auth', 'token'], { encoding: 'utf8' }).trim();
  } catch {
    /* unauthenticated is rate limited, but works */
  }
}

async function gh<T>(path: string): Promise<T> {
  const res = await fetch(`https://api.github.com/${path}`, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'quellbot-bench',
      ...(ghToken ? { Authorization: `Bearer ${ghToken}` } : {}),
    },
  });
  if (!res.ok) throw new Error(`GitHub ${path}: HTTP ${res.status}`);
  return (await res.json()) as T;
}

async function fileText(repo: string, path: string, ref: string): Promise<string | null> {
  try {
    const f = await gh<{ content?: string; encoding?: string }>(
      `repos/${repo}/contents/${encodeURIComponent(path).replaceAll('%2F', '/')}?ref=${ref}`,
    );
    return f.content && f.encoding === 'base64' ? Buffer.from(f.content, 'base64').toString('utf8') : null;
  } catch {
    return null;
  }
}

interface PrFile {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string;
}

/**
 * Everything the production review path hands reviewDiff, rebuilt for a
 * benchmark PR. The diff is base...head (three dots, from the merge base), as
 * the benchmark's own reviewers use. Defaults stand in for repository config,
 * and the CI section is left out: CI status at a historical commit is not
 * available.
 */
async function buildInput(
  pr: BenchPr,
): Promise<{ title: string; body: string; diff: string; conventions?: string; extras: ReviewExtras; files: PrFile[] }> {
  const meta = await gh<{ title: string; body: string | null }>(`repos/${pr.repo}/pulls/${pr.number}`);
  const cmp = await gh<{ files?: PrFile[] }>(`repos/${pr.repo}/compare/${pr.base}...${pr.head}`);
  const files = cmp.files ?? [];
  const diff = collectDiff(files);
  // The production helper, over a read-only GitHub reader for this repository:
  // the linked issue, and whole files at the reviewed commit for small PRs.
  const reader = {
    getIssue: async (_repoId: bigint, n: number) => {
      const iss = await gh<{
        number: number;
        title: string;
        body: string | null;
        state: 'open' | 'closed';
        user?: { login?: string };
        pull_request?: unknown;
      }>(`repos/${pr.repo}/issues/${n}`).catch(() => null);
      return iss
        ? {
            number: iss.number,
            title: iss.title,
            body: iss.body,
            authorLogin: iss.user?.login ?? '',
            state: iss.state,
            isPullRequest: iss.pull_request != null,
          }
        : null;
    },
    getFileText: (path: string, ref?: string) => fileText(pr.repo, path, ref ?? pr.head),
  };
  const additions = files.reduce((a, f) => a + f.additions, 0);
  const extras = await buildReviewExtras(
    reader,
    { body: meta.body, head: { ref: pr.head }, additions },
    files,
    DEFAULT_CONFIG.review,
    false,
  );
  const conventions = await loadConventions({ getFileText: (p, ref) => fileText(pr.repo, p, ref ?? pr.base) }, pr.base);
  return { title: meta.title, body: meta.body ?? '', diff, ...(conventions ? { conventions } : {}), extras, files };
}

// ---------------------------------------------------------------- the claude CLI

/** An empty working directory: a review prompt is self-contained, as in the sandbox. */
const emptyDir = mkdtempSync(join(tmpdir(), 'quellbot-aacr-cwd-'));

/** Set once the CLI reports a usage or rate limit; no new PR starts after that. */
let limitHit = '';

interface ClaudeOut {
  text: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

/**
 * One `claude -p` call. The flags are the sandbox's prompt mode (output JSON,
 * pinned model, 12 turns, every tool denied, the system prompt appended to
 * Claude Code's own). Locally we also skip the developer's settings, MCP
 * servers and CLAUDE.md files so they cannot leak into the review.
 */
function claude(
  modelId: string,
  userPrompt: string,
  system: { append?: string; replace?: string },
  timeoutMs = 15 * 60_000,
): Promise<ClaudeOut | null> {
  const args = [
    '-p',
    '--output-format',
    'json',
    '--model',
    modelId,
    '--max-turns',
    '12',
    '--disallowedTools',
    'Bash,Read,Edit,Write,Glob,Grep,WebFetch,WebSearch,Task,TodoWrite,NotebookEdit',
    '--setting-sources',
    '',
    '--strict-mcp-config',
    '--no-session-persistence',
    ...(system.append ? ['--append-system-prompt', system.append] : []),
    ...(system.replace ? ['--system-prompt', system.replace] : []),
  ];
  return new Promise((resolve) => {
    const child = spawn('claude', args, { cwd: emptyDir, env: { ...process.env, CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1' } });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('close', () => {
      clearTimeout(timer);
      let j: { subtype?: string; is_error?: boolean; result?: unknown; total_cost_usd?: number; usage?: Record<string, number> } | null =
        null;
      try {
        j = JSON.parse(out);
      } catch {
        /* not JSON: handled below */
      }
      const text = typeof j?.result === 'string' ? j.result : '';
      if (
        /usage limit|rate limit|limit reached|hit your limit|out of extra usage/i.test(`${text} ${err} ${j ? '' : out}`) &&
        (!j || j.is_error)
      ) {
        limitHit ||= (text || err || out).slice(0, 200);
        return resolve(null);
      }
      if (!j || j.subtype !== 'success' || j.is_error || !text) {
        console.error(`  claude call failed: ${(text || err || out).slice(0, 200)}`);
        return resolve(null);
      }
      const u = j.usage ?? {};
      resolve({
        text,
        // The benchmark counts Claude input as fresh + cache read + cache write.
        inputTokens: (u['input_tokens'] ?? 0) + (u['cache_read_input_tokens'] ?? 0) + (u['cache_creation_input_tokens'] ?? 0),
        outputTokens: u['output_tokens'] ?? 0,
        costUsd: j.total_cost_usd ?? 0,
      });
    });
    child.stdin.end(userPrompt);
  });
}

// ---------------------------------------------------------------- review

interface PrResult {
  url: string;
  language: string;
  changedLines: number;
  files: number;
  diffChars: number;
  model: string;
  ok: boolean;
  /** The findings as the model returned them. */
  findings: Finding[];
  /** The findings after the position check, as they would be posted. Absent in results from before the check. */
  posted?: Finding[];
  placement?: PlacementStats;
  summary: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  wallSeconds: number;
}

const resultPath = (pr: BenchPr): string => join(outDir, `${pr.repo.replace('/', '__')}#${pr.number}.json`);

async function reviewPr(pr: BenchPr): Promise<void> {
  const t0 = Date.now();
  const input = await buildInput(pr);
  const acc = { calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
  // The real reviewer, driven through the local CLI instead of a runner.
  const run: EngineRun = async (_cred, m, sys, usr) => {
    const r = await claude(m, usr, { append: sys });
    if (!r) return null;
    acc.calls++;
    acc.inputTokens += r.inputTokens;
    acc.outputTokens += r.outputTokens;
    acc.costUsd += r.costUsd;
    return { text: r.text, usage: { inputTokens: r.inputTokens, outputTokens: r.outputTokens }, costUsd: r.costUsd };
  };
  const review = await reviewDiff(
    { kind: 'claude_oauth_token', secret: '' },
    model,
    {
      title: input.title,
      body: input.body,
      diff: input.diff,
      ...(input.conventions ? { conventions: input.conventions } : {}),
    },
    run,
    input.extras,
  );
  if (limitHit) return; // a partial review is not a result; leave it for the next run
  const placement = placeFindings(review?.findings ?? [], diffHunks(input.files));
  const result: PrResult = {
    url: pr.url,
    language: pr.language,
    changedLines: pr.changedLines,
    files: input.files.length,
    diffChars: input.diff.length,
    model,
    ok: review !== null,
    findings: review?.findings ?? [],
    posted: [...placement.inline, ...placement.summary],
    placement: placement.stats,
    summary: review?.summary ?? '',
    ...acc,
    wallSeconds: Math.round((Date.now() - t0) / 100) / 10,
  };
  writeFileSync(resultPath(pr), JSON.stringify(result, null, 2));
  console.log(`  done ${pr.url}: ${result.ok ? `${result.findings.length} findings` : 'FAILED'} in ${result.wallSeconds}s`);
}

async function reviewAll(prs: BenchPr[]): Promise<void> {
  const todo = prs.filter((p) => !existsSync(resultPath(p)));
  console.log(`reviewing ${todo.length} of ${prs.length} PRs with ${model} (${prs.length - todo.length} already done)`);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < todo.length && !limitHit) {
      const pr = todo[next++]!;
      console.log(`  start ${pr.url} (${pr.language}, ${pr.changedLines} lines)`);
      try {
        await reviewPr(pr);
      } catch (e) {
        console.error(`  error on ${pr.url}: ${(e as Error).message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, todo.length) }, worker));
  if (limitHit) console.error(`\nstopped: the claude CLI reported a limit (${limitHit}). Rerun later to resume.`);
}

// ---------------------------------------------------------------- scoring

/** Judge verdicts are cached by prompt, so rescoring never pays twice. */
const judgeCachePath = join(outDir, `judge-cache.${judgeModel}.json`);
const judgeCache: Record<string, string> = existsSync(judgeCachePath) ? JSON.parse(readFileSync(judgeCachePath, 'utf8')) : {};

async function judge(refNote: string, genNote: string): Promise<boolean> {
  const prompt = judgePrompt(refNote, genNote);
  const key = createHash('sha256').update(prompt).digest('hex');
  let answer = judgeCache[key];
  if (answer === undefined) {
    // A plain chat call, as upstream makes it: no tools, no agent system prompt.
    const r = await claude(judgeModel, prompt, { replace: 'You are a helpful assistant.' }, 5 * 60_000);
    if (!r) return false; // upstream also counts a failed judge call as no match
    answer = r.text;
    judgeCache[key] = answer;
    writeFileSync(judgeCachePath, JSON.stringify(judgeCache));
  }
  return judgeSaysMatch(answer);
}

/** A quellbot finding as the benchmark sees it: a right-side comment. Praise is not an issue report, so it is left out. */
function toBenchComment(f: Finding): BenchComment | null {
  if (f.severity === 'praise' || !f.note.trim()) return null;
  const from = f.line ?? null;
  const to = f.endLine ?? f.line ?? null;
  return { note: f.note, path: f.file, side: 'right', fromLine: from, toLine: to };
}

interface PrScore {
  url: string;
  language: string;
  expected: number;
  generated: number;
  lineMatches: number;
  semanticMatches: number;
  references: ScoredReference[];
}

async function scoreAll(prs: BenchPr[]): Promise<void> {
  const scores: PrScore[] = [];
  const results: PrResult[] = [];
  let failed = 0;
  let praise = 0;
  const placed: PlacementStats = { kept: 0, snapped: 0, moved: 0 };
  for (const pr of prs) {
    if (!existsSync(resultPath(pr))) continue; // not reviewed: excluded, as upstream does
    const res = JSON.parse(readFileSync(resultPath(pr), 'utf8')) as PrResult;
    if (!res.ok) failed++;
    results.push(res);
    praise += res.findings.filter((f) => f.severity === 'praise').length;
    if (res.placement) for (const k of ['kept', 'snapped', 'moved'] as const) placed[k] += res.placement[k];
    const findings = rawPositions || !res.posted ? res.findings : res.posted;
    const generated = findings.map(toBenchComment).filter((c): c is BenchComment => c !== null);
    const refs = await matchComments(pr.references, generated, judge, lineK);
    scores.push({
      url: pr.url,
      language: pr.language,
      expected: refs.length,
      generated: generated.length,
      lineMatches: refs.filter((r) => r.lineMatch).length,
      semanticMatches: refs.filter((r) => r.semanticMatch).length,
      references: refs,
    });
  }
  const total = summarize(
    scores.reduce(
      (a, s) => ({
        expected: a.expected + s.expected,
        generated: a.generated + s.generated,
        lineMatches: a.lineMatches + s.lineMatches,
        semanticMatches: a.semanticMatches + s.semanticMatches,
      }),
      { expected: 0, generated: 0, lineMatches: 0, semanticMatches: 0 },
    ),
  );
  const n = results.length || 1;
  const avg = {
    wallSeconds: Math.round(results.reduce((a, r) => a + r.wallSeconds, 0) / n),
    inputTokens: Math.round(results.reduce((a, r) => a + r.inputTokens, 0) / n),
    outputTokens: Math.round(results.reduce((a, r) => a + r.outputTokens, 0) / n),
    costUsd: Math.round((results.reduce((a, r) => a + r.costUsd, 0) / n) * 100) / 100,
  };
  const summary = {
    model,
    judgeModel,
    lineK,
    sampled: prs.length,
    evaluated: results.length,
    failedReviews: failed,
    praiseExcluded: praise,
    positions: rawPositions ? 'raw' : 'checked',
    placement: placed,
    ...total,
    avg,
    perPr: scores,
  };
  const summaryPath = join(outDir, rawPositions ? 'summary.raw-positions.json' : 'summary.json');
  writeFileSync(summaryPath, JSON.stringify(summary, null, 2));

  const pct = (x: number): string => `${(x * 100).toFixed(1)}%`;
  console.log(`\nAACR-Bench, ${results.length} PRs, reviewer ${model}, judge ${judgeModel}, line k=${lineK}`);
  console.log(`| Precision | Recall | F1 | Line precision | Line recall | Avg time | Avg tokens (in / out) |`);
  console.log(`| --- | --- | --- | --- | --- | --- | --- |`);
  console.log(
    `| ${pct(total.precision)} (${total.semanticMatches}/${total.generated}) | ${pct(total.recall)} (${total.semanticMatches}/${total.expected}) | ${pct(total.f1)} | ${pct(total.linePrecision)} | ${pct(total.lineRecall)} | ${avg.wallSeconds}s | ${avg.inputTokens} / ${avg.outputTokens} |`,
  );
  console.log(
    `\nPositions ${rawPositions ? 'as the model gave them' : 'checked against the diff'}: ${placed.kept} kept, ${placed.snapped} snapped to the quoted line, ${placed.moved} moved to the summary.`,
  );
  console.log(`${failed} review(s) failed, ${praise} praise note(s) excluded. Per-PR detail: ${summaryPath}`);
}

// ---------------------------------------------------------------- main

const all = await loadDataset();
const only = flag('prs');
const prs = only ? all.filter((p) => only.split(',').includes(p.url)) : stratifiedSample(all, sampleSize, seed);
console.log(`AACR-Bench: ${all.length} PRs loaded; ${prs.length} selected. Results in ${outDir}`);
if (!scoreOnly) await reviewAll(prs);
await scoreAll(prs);
