/**
 * Choosing the review rules for one review pass: quellbot's own focused rules
 * (prompts/rules/) and the repository's `review.rules`, each picked by the
 * files in that pass. Deterministic: the same diff always gets the same rules.
 */
import type { RepoReviewRule } from '../../config/schema.ts';
import { matchAny } from '../../domain/glob.ts';
import { fence } from '../../prompts/fence.ts';
import type { ReviewRule } from '../../prompts/rules.ts';

/** One file of a diff as collectDiff frames it, with its added lines. */
export interface DiffFile {
  path: string;
  added: string[];
}

// collectDiff's header: `--- path (status, +3 -1) ---`.
const HEADER = /^--- (.+) \([a-z_]+, \+\d+ -\d+\) ---$/;
// A content pattern only ever sees this much of a line, so a long minified
// line cannot make a match slow.
const MAX_LINE = 500;

/**
 * The files in a diff and their added lines. A diff line can imitate a file
 * header, but all that buys is another of quellbot's own rules in the prompt,
 * never text of the author's choosing.
 */
export function diffFiles(diff: string): DiffFile[] {
  const files: DiffFile[] = [];
  let cur: DiffFile | null = null;
  for (const line of diff.split('\n')) {
    const header = HEADER.exec(line);
    if (header) {
      cur = { path: header[1]!, added: [] };
      files.push(cur);
    } else if (cur && line.startsWith('+')) {
      cur.added.push(line.slice(1, MAX_LINE + 1));
    }
  }
  return files;
}

/** A rule's selector: path globs, and optionally a pattern an added line must match. */
interface Selector {
  paths: readonly string[];
  content?: RegExp;
}

/** The rules, in their own order, that apply to at least one of `files`. */
export function matchRules<R extends Selector>(rules: readonly R[], files: readonly DiffFile[]): R[] {
  return rules.filter((rule) =>
    files.some((f) => matchAny(rule.paths, f.path) && (!rule.content || f.added.some((line) => rule.content!.test(line)))),
  );
}

/** quellbot's rules and the repository's rules that apply to the files in `diff`. */
export function selectRules(
  diff: string,
  builtin: readonly ReviewRule[],
  repo: readonly RepoReviewRule[],
): { builtin: ReviewRule[]; repo: RepoReviewRule[] } {
  const files = diffFiles(diff);
  return { builtin: matchRules(builtin, files), repo: matchRules(repo, files) };
}

// Enough for the configured maximum of rules at a sensible length; the
// schema bounds each rule, this bounds them together.
const REPO_RULES_BUDGET = 8000;

/**
 * The repository's matching rules as a section of the user message. They are
 * maintainer guidance from quellbot.yml, so they are fenced as repository
 * config like `review.instructions`, with quellbot's heading outside.
 */
export function repoRulesSection(rules: readonly RepoReviewRule[]): string {
  if (!rules.length) return '';
  const text = rules.map((r) => `Paths: ${r.paths.join(', ')}\n${r.instructions}`).join('\n\n');
  return `REPOSITORY REVIEW RULES (from the repository's quellbot.yml, for the files in this review):\n${fence('review_rules', text.slice(0, REPO_RULES_BUDGET))}\n\n`;
}
