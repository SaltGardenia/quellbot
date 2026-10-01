/**
 * AACR-Bench scoring, ported from the benchmark's own evaluator
 * (github.com/alibaba/aacr-bench, evaluation/judge.py and evaluate.py) so a
 * quellbot number is comparable with the numbers Alibaba publishes.
 *
 * A reference comment is matched in four stages, in order: same file path,
 * same diff side, line ranges overlapping or within k lines (k = 1 by
 * default), then an LLM judge saying the two comments raise the same concern.
 * A generated comment can count toward at most one line match and one
 * semantic match. Precision is semantic matches over generated comments,
 * recall is semantic matches over reference comments, and F1 is computed
 * from the rounded precision and recall, exactly as upstream does.
 *
 * Only the matching and arithmetic live here. The judge is passed in, so this
 * module has no process or network side effects and can be tested directly.
 */

/** One comment on a diff, reference or generated. Lines are a closed range. */
export interface BenchComment {
  note: string;
  path: string;
  side: 'left' | 'right' | null;
  fromLine: number | null;
  toLine: number | null;
}

/** A reference comment after matching, with what (if anything) it matched. */
export interface ScoredReference extends BenchComment {
  lineMatch: boolean;
  semanticMatch: boolean;
  matchedNote: string;
}

/** Decides whether two review comments raise the same concern. */
export type Judge = (referenceNote: string, generatedNote: string) => Promise<boolean>;

/** Upstream's line rule: ranges [aFrom, aTo] and [bFrom, bTo] overlap, or the gap between them is at most k. */
export function linesClose(aFrom: number, aTo: number, bFrom: number, bTo: number, k = 1): boolean {
  const overlap = !(aFrom > bTo || aTo < bFrom);
  const distance = overlap ? 0 : Math.min(Math.abs(aFrom - bTo), Math.abs(aTo - bFrom));
  return distance <= k;
}

function normalizePath(path: string): string {
  return path ? path.replaceAll('\\/', '/').replaceAll('\\', '/') : '';
}

/** Upstream strips collapsed "thinking" blocks before comparing notes. */
function stripThinking(text: string): string {
  return (text || '')
    .replace(/<details>[\s\S]*?<\/details>/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Match every reference comment against the generated ones. Mirrors upstream
 * `evaluate_comments` step for step, including its order of checks: a missing
 * path, side or line on either side skips that stage rather than failing it.
 */
export async function matchComments(
  references: BenchComment[],
  generated: BenchComment[],
  judge: Judge,
  k = 1,
): Promise<ScoredReference[]> {
  const usedByLine = new Set<number>();
  const usedBySemantic = new Set<number>();
  const out: ScoredReference[] = [];

  for (const ref of references) {
    const scored: ScoredReference = { ...ref, lineMatch: false, semanticMatch: false, matchedNote: '' };
    out.push(scored);
    const refNote = stripThinking(ref.note);
    if (!refNote) continue;
    const refPath = normalizePath(ref.path);

    for (let i = 0; i < generated.length; i++) {
      const gen = generated[i]!;
      const genNote = stripThinking(gen.note);
      if (!genNote) continue;
      const genPath = normalizePath(gen.path);
      if (refPath && genPath && refPath !== genPath) continue;
      if (ref.side != null && gen.side != null && ref.side !== gen.side) continue;
      if (ref.fromLine != null && ref.toLine != null && gen.fromLine != null && gen.toLine != null) {
        if (!linesClose(ref.fromLine, ref.toLine, gen.fromLine, gen.toLine, k)) continue;
      }
      if (!scored.lineMatch && !usedByLine.has(i)) {
        scored.lineMatch = true;
        usedByLine.add(i);
      }
      if (usedBySemantic.has(i)) continue;
      if (await judge(refNote, genNote)) {
        scored.semanticMatch = true;
        scored.matchedNote = gen.note;
        usedBySemantic.add(i);
        break;
      }
    }
  }
  return out;
}

/** Totals across the evaluated PRs. */
export interface BenchTotals {
  expected: number;
  generated: number;
  lineMatches: number;
  semanticMatches: number;
}

export interface BenchSummary extends BenchTotals {
  precision: number;
  recall: number;
  f1: number;
  linePrecision: number;
  lineRecall: number;
  lineF1: number;
}

const round3 = (x: number): number => Math.round(x * 1000) / 1000;
const ratio = (a: number, b: number): number => (b ? round3(a / b) : 0);
const f1 = (p: number, r: number): number => (p + r > 0 ? round3((2 * p * r) / (p + r)) : 0);

/** Upstream `_compute_summary`: micro-averaged over every comment in the run. */
export function summarize(t: BenchTotals): BenchSummary {
  const precision = ratio(t.semanticMatches, t.generated);
  const recall = ratio(t.semanticMatches, t.expected);
  const linePrecision = ratio(t.lineMatches, t.generated);
  const lineRecall = ratio(t.lineMatches, t.expected);
  return { ...t, precision, recall, f1: f1(precision, recall), linePrecision, lineRecall, lineF1: f1(linePrecision, lineRecall) };
}

/** The judge prompt, word for word from upstream judge.py (its dash character is kept, as an escape). */
export function judgePrompt(referenceNote: string, generatedNote: string): string {
  const task =
    'Determine whether two given review comments express the same concern or ' +
    'suggestion. Ignore differences in wording, tone, or formatting\u2014focus solely ' +
    'on semantic equivalence of the underlying issue. If the core intent and ' +
    'technical substance are identical, answer "yes"; otherwise, answer "no".';
  const taskAgain =
    'Determine whether the two review comments given above express the same concern or ' +
    'suggestion. Ignore differences in wording, tone, or formatting\u2014focus ' +
    'solely on semantic equivalence of the underlying issue. If the core intent and ' +
    'technical substance are identical, answer "yes"; otherwise, answer "no".';
  return (
    '-Role-\n' +
    'You are an expert code reviewer assistant specialized in analyzing and ' +
    'comparing code review comments.\n\n' +
    `-Task-\n${task}\n\n` +
    `Review Comment 1:\n${referenceNote}\n\n` +
    `Review Comment 2:\n${generatedNote}\n\n` +
    `-Task-\n${taskAgain}\n\n` +
    'Your answer:'
  );
}

/**
 * Upstream's reading of the judge's answer: a match when the reply contains
 * "yes" (or similar, same, identical, equivalent) and, if it says "yes", no
 * "no" appears before the first "yes".
 */
export function judgeSaysMatch(answer: string): boolean {
  const t = answer.trim().toLowerCase();
  const positive = ['yes', 'similar', 'same', 'identical', 'equivalent'].some((w) => t.includes(w));
  const noBeforeYes = t.includes('yes') ? t.split('yes')[0]!.includes('no') : false;
  return positive && !noBeforeYes;
}
