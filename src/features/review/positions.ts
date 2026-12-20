/**
 * Where each finding goes before the review is posted. The model names a file
 * and a line, but it counts lines by eye, so the line can be off by a few or
 * outside the diff altogether, and GitHub rejects an inline comment on a line
 * the diff does not show. Every finding's position is checked here against the
 * lines the diff can carry a comment on, deterministically, with no model call:
 *
 * - a position on the diff is kept;
 * - a position off the diff whose note quotes code found in the nearest hunk
 *   of that file is snapped to the line holding the quote;
 * - anything else becomes a general note in the summary, naming its file but
 *   no line, so a wrong line number is never shown.
 */
import type { Finding } from './analyze.ts';

/** A line the diff shows on its right side, which an inline comment can attach to. */
interface DiffLine {
  line: number;
  /** The line's text without the diff marker. */
  text: string;
}

/** Each file's hunks, every hunk the commentable lines it shows, in order. */
export type DiffHunks = Map<string, DiffLine[][]>;

/** Split every file's patch into hunks of commentable (added or context) lines. */
export function diffHunks(files: ReadonlyArray<{ filename: string; patch?: string }>): DiffHunks {
  const map: DiffHunks = new Map();
  for (const f of files) {
    if (!f.patch) continue;
    const hunks: DiffLine[][] = [];
    let hunk: DiffLine[] | null = null;
    let newLine = 0;
    for (const raw of f.patch.split('\n')) {
      if (raw.startsWith('@@')) {
        const m = /\+(\d+)/.exec(raw);
        newLine = m ? parseInt(m[1]!, 10) : newLine;
        hunk = [];
        hunks.push(hunk);
        continue;
      }
      const c = raw[0];
      if (c === '\\') continue; // "\ No newline at end of file"
      if (c === '-') continue; // removed line, no new-side number
      if (c === '+' || c === ' ' || raw === '') {
        if (!hunk) {
          hunk = [];
          hunks.push(hunk);
        }
        hunk.push({ line: newLine, text: raw.slice(1) });
        newLine++;
      }
    }
    map.set(
      f.filename,
      hunks.filter((h) => h.length),
    );
  }
  return map;
}

/** What placement did to a set of findings: how many kept, snapped and moved. */
export interface PlacementStats {
  /** Findings whose position was already on the diff. */
  kept: number;
  /** Findings moved to the line in the same hunk that holds the code they quote. */
  snapped: number;
  /** Findings with a line that could not be placed, turned into general notes in the summary. */
  moved: number;
}

export interface Placement {
  /** Findings to post inline, each on a commentable line (and range) of the diff. */
  inline: Finding[];
  /** Findings for the summary: praise, findings with no line, and the moved ones. */
  summary: Finding[];
  stats: PlacementStats;
}

// A quote shorter than this (`i`, `x`) matches too many lines to say where a finding belongs.
const MIN_QUOTE = 4;

/** Decide where every finding goes. Pure: the diff and the findings in, the placement out. */
export function placeFindings(findings: readonly Finding[], hunks: DiffHunks): Placement {
  const out: Placement = { inline: [], summary: [], stats: { kept: 0, snapped: 0, moved: 0 } };
  for (const f of findings) {
    // Praise and findings with no line belong in the summary, as they always have.
    if (f.severity === 'praise' || f.line == null) {
      out.summary.push(f);
      continue;
    }
    const fileHunks = hunks.get(f.file) ?? [];
    const home = fileHunks.find((h) => h.some((l) => l.line === f.line));
    if (home) {
      out.inline.push(keepRange(f, home));
      out.stats.kept++;
      continue;
    }
    const snapped = snap(f, fileHunks);
    if (snapped) {
      out.inline.push(snapped);
      out.stats.snapped++;
      continue;
    }
    out.summary.push(generalNote(f));
    out.stats.moved++;
  }
  return out;
}

/**
 * A finding whose start line is on the diff. Its range survives only when every
 * line of it is in the same hunk (GitHub's rule for a multi-line comment);
 * otherwise it narrows to the start line, and a suggestion written for the
 * whole range is dropped, since committing it on one line would be wrong.
 */
function keepRange(f: Finding, hunk: DiffLine[]): Finding {
  if (f.endLine == null || f.endLine === f.line) return f;
  const lines = new Set(hunk.map((l) => l.line));
  let whole = true;
  for (let n = f.line!; n <= f.endLine; n++) if (!lines.has(n)) whole = false;
  if (whole) return f;
  const { endLine: _end, suggestion: _suggestion, ...rest } = f;
  return rest;
}

/**
 * Snap an off-diff finding to the line of the nearest hunk that holds code its
 * note quotes in backticks. Longer quotes are tried first, as they say more,
 * and among lines that hold a quote the one closest to the reported line wins.
 * The range and any suggestion are dropped: the model got the line wrong, so
 * its range cannot be trusted to say which lines a suggestion replaces.
 */
function snap(f: Finding, fileHunks: DiffLine[][]): Finding | null {
  const hunk = nearestHunk(fileHunks, f.line!);
  if (!hunk) return null;
  const quotes = [...f.note.matchAll(/`([^`\n]+)`/g)]
    .map((m) => m[1]!.trim())
    .filter((q) => q.length >= MIN_QUOTE)
    .sort((a, b) => b.length - a.length);
  for (const q of quotes) {
    const hits = hunk.filter((l) => l.text.includes(q));
    if (!hits.length) continue;
    const best = hits.reduce((a, b) => (Math.abs(b.line - f.line!) < Math.abs(a.line - f.line!) ? b : a));
    const { endLine: _end, suggestion: _suggestion, ...rest } = f;
    return { ...rest, line: best.line };
  }
  return null;
}

/** The hunk whose lines lie closest to `line`. */
function nearestHunk(fileHunks: DiffLine[][], line: number): DiffLine[] | null {
  let best: DiffLine[] | null = null;
  let bestDistance = Infinity;
  for (const h of fileHunks) {
    const first = h[0]!.line;
    const last = h[h.length - 1]!.line;
    const distance = line < first ? first - line : line > last ? line - last : 0;
    if (distance < bestDistance) {
      best = h;
      bestDistance = distance;
    }
  }
  return best;
}

/** The finding as a general note: its file stays, its line, range and suggestion go. */
function generalNote(f: Finding): Finding {
  const { line: _line, endLine: _end, suggestion: _suggestion, ...rest } = f;
  return rest;
}

/** One log-friendly line on how the findings were placed, or '' when nothing moved. */
export function describePlacement(stats: PlacementStats): string {
  const parts = [
    stats.snapped ? `${stats.snapped} snapped to the quoted line` : '',
    stats.moved ? `${stats.moved} moved to the summary` : '',
  ];
  return parts.filter(Boolean).join(', ');
}
