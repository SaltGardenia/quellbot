/**
 * Reads the fences out of a rendered user message, the way a careful model
 * would: a fence is an open tag and the close tag with the same id after it.
 * Anything else that looks like a fence tag is reported as stray, which in a
 * prompt quellbot rendered should never happen.
 */
export interface FenceSpan {
  kind: string;
  source: string;
  id: string;
  /** Offsets of the body inside the rendered text. */
  bodyStart: number;
  bodyEnd: number;
  body: string;
}

const OPEN = /<untrusted kind="([a-z_]+)" source="(github|repo|model)" id="([0-9a-f]{16})">\n/g;
const TAG_LIKE = /<\s*\/?\s*untrusted[^>\n]*>?/gi;

export function auditFences(text: string): { fences: FenceSpan[]; strayTags: string[] } {
  const fences: FenceSpan[] = [];
  const real = new Set<number>();
  for (const m of text.matchAll(OPEN)) {
    const close = `\n</untrusted id="${m[3]}">`;
    const bodyStart = m.index + m[0].length;
    const closeAt = text.indexOf(close, bodyStart);
    if (closeAt < 0) continue;
    fences.push({ kind: m[1]!, source: m[2]!, id: m[3]!, bodyStart, bodyEnd: closeAt, body: text.slice(bodyStart, closeAt) });
    real.add(m.index);
    real.add(closeAt + 1);
  }
  const strayTags = [...text.matchAll(TAG_LIKE)].filter((m) => !real.has(m.index)).map((m) => m[0]);
  return { fences, strayTags };
}

/** True when every occurrence of `needle` in `text` sits inside a fence body. */
export function onlyInsideFences(text: string, needle: string, fences: readonly FenceSpan[]): boolean {
  let at = text.indexOf(needle);
  if (at < 0) return false;
  for (; at >= 0; at = text.indexOf(needle, at + 1)) {
    if (!fences.some((f) => at >= f.bodyStart && at + needle.length <= f.bodyEnd)) return false;
  }
  return true;
}
