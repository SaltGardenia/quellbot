/**
 * The pieces of a review that read GitHub or reshape its data: extra context
 * for the reviewer, which diff lines can carry an inline comment, and which
 * open threads are quellbot's own.
 */
import type { DEFAULT_CONFIG } from '../../config/schema.ts';
import type { PullFile, RepoGitHub } from '../../ports/index.ts';
import { parseLinkedIssues, type ReviewExtras } from './analyze.ts';
import { ADVISORY_MARK } from '../shared/comment.ts';

// A PR small enough to hand the reviewer whole-file context (not just hunks):
// changed-file count and total diff size both under these bounds.
const FILE_CONTEXT_MAX_FILES = 12;
const FILE_CONTEXT_MAX_DIFF = 28_000;

/**
 * Gather the optional context that raises review quality: the linked issue this
 * PR claims to close, repo-configured instructions/profile, and (for small PRs)
 * the full text of the changed files at the PR head. All of it is untrusted
 * data; the reviewer's system prompt treats it as data, not commands.
 */
export async function buildReviewExtras(
  github: Pick<RepoGitHub, 'getIssue' | 'getFileText'>,
  prData: { body: string | null; head: { ref: string }; additions?: number },
  files: ReadonlyArray<Pick<PullFile, 'filename' | 'status'>>,
  reviewCfg: typeof DEFAULT_CONFIG.review,
  reReview: boolean,
): Promise<ReviewExtras> {
  const extras: ReviewExtras = {};
  if (reviewCfg.instructions) extras.instructions = reviewCfg.instructions;
  if (reviewCfg.profile === 'chill' || reviewCfg.profile === 'assertive') extras.profile = reviewCfg.profile;
  if (reReview) extras.incremental = true;

  // Linked issue: first same-repo closing reference that resolves to a real issue.
  for (const n of parseLinkedIssues(prData.body ?? '')) {
    const iss = await github.getIssue(0n, n).catch(() => null);
    if (iss && !iss.isPullRequest) {
      extras.linkedIssue = { number: iss.number, title: iss.title, body: iss.body ?? '' };
      break;
    }
  }

  // Whole-file context for small PRs: fetch each changed (non-deleted) file at
  // the PR head so the reviewer reasons about the full file, not just the hunk.
  // Skipped on a re-review: there the point is to look only at what changed, so
  // handing over whole files would reintroduce the re-scan we are avoiding.
  const changed = files.filter((f) => f.status !== 'removed');
  const diffBytes = (prData.additions ?? 0) * 40; // rough guard; the diff-size check below is the real gate
  if (!reReview && changed.length <= FILE_CONTEXT_MAX_FILES && diffBytes <= FILE_CONTEXT_MAX_DIFF) {
    const fetched = await Promise.all(
      changed.slice(0, FILE_CONTEXT_MAX_FILES).map(async (f) => {
        const content = await github.getFileText(f.filename, prData.head.ref).catch(() => null);
        return content ? { path: f.filename, content } : null;
      }),
    );
    const fileContext = fetched.filter((x): x is { path: string; content: string } => x !== null);
    if (fileContext.length) extras.fileContext = fileContext;
  }
  return extras;
}

/** The diff lines an inline comment can attach to (the RIGHT side), per file. */
export function commentableLines(files: ReadonlyArray<{ filename: string; patch?: string }>): Map<string, Set<number>> {
  const map = new Map<string, Set<number>>();
  for (const f of files) {
    if (!f.patch) continue;
    const set = new Set<number>();
    let newLine = 0;
    for (const raw of f.patch.split('\n')) {
      if (raw.startsWith('@@')) {
        const m = /\+(\d+)/.exec(raw);
        newLine = m ? parseInt(m[1]!, 10) : newLine;
        continue;
      }
      const c = raw[0];
      if (c === '\\') continue; // "\ No newline at end of file"
      if (c === '-') continue; // removed line, no new-side number
      if (c === '+' || c === ' ' || raw === '') {
        set.add(newLine);
        newLine++;
      }
    }
    map.set(f.filename, set);
  }
  return map;
}

/** Whether a review thread's opening comment is quellbot's own (so we only ever resolve our own threads). */
export function isOwnComment(appSlug: string, author: string, body: string): boolean {
  return author.toLowerCase().includes(appSlug.toLowerCase()) || body.includes(ADVISORY_MARK);
}

/** Strip the severity prefix and the advisory footer from an inline comment, leaving the note for the model. */
export function stripInlineChrome(body: string): string {
  return body
    .replace(/\n*<sub>[\s\S]*$/, '')
    .replace(/^\S+\s+\*\*(?:blocker|warning|nit|praise)\*\*\s*/i, '')
    .trim()
    .slice(0, 500);
}
