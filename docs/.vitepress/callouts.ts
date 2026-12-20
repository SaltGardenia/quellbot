/**
 * The two callouts every guide ends with:
 *
 *   ::: check
 *   Open the console. The repository shows a green "Connected" badge.
 *   :::
 *
 *   ::: trouble
 *   **The run never starts.** The webhook secret does not match...
 *   :::
 *
 * An optional title replaces the default one: `::: check After the deploy`.
 * They nest like VitePress's own containers, so a `::: details` can sit inside
 * a `:::: trouble` block when the outer fence is longer.
 *
 * VitePress bundles its container plugin privately, so this is a small block
 * rule of our own rather than a new dependency.
 */
import type { MarkdownRenderer } from 'vitepress';

type BlockRule = Parameters<MarkdownRenderer['block']['ruler']['before']>[2];
type BlockState = Parameters<BlockRule>[0];

interface Callout {
  name: string;
  title: string;
}

const CALLOUTS: Callout[] = [
  { name: 'check', title: 'Check it worked' },
  { name: 'trouble', title: 'Troubleshooting' },
];

const COLON = 0x3a;

function markerRun(src: string, pos: number, max: number): number {
  let end = pos;
  while (end < max && src.charCodeAt(end) === COLON) end++;
  return end - pos;
}

function addCallout(md: MarkdownRenderer, { name, title }: Callout): void {
  const open = `callout_${name}_open`;
  const close = `callout_${name}_close`;

  function rule(state: BlockState, startLine: number, endLine: number, silent: boolean): boolean {
    const start = state.bMarks[startLine]! + state.tShift[startLine]!;
    const max = state.eMarks[startLine]!;
    const markers = markerRun(state.src, start, max);
    if (markers < 3) return false;

    const params = state.src.slice(start + markers, max).trim();
    const [kind = '', ...rest] = params.split(/\s+/);
    if (kind !== name) return false;
    if (silent) return true;

    // Find the closing fence: at least as many colons, nothing after them.
    let next = startLine;
    let closed = false;
    while (++next < endLine) {
      const s = state.bMarks[next]! + state.tShift[next]!;
      const e = state.eMarks[next]!;
      if (s < e && state.sCount[next]! < state.blkIndent) break;
      if (state.sCount[next]! - state.blkIndent >= 4) continue;
      const run = markerRun(state.src, s, e);
      if (run < markers) continue;
      if (state.src.slice(s + run, e).trim() !== '') continue;
      closed = true;
      break;
    }

    const parent = state.parentType;
    const lineMax = state.lineMax;
    state.parentType = 'container' as typeof state.parentType;
    state.lineMax = next;

    const token = state.push(open, 'div', 1);
    token.block = true;
    token.markup = ':'.repeat(markers);
    token.info = rest.join(' ');
    token.map = [startLine, next];
    state.md.block.tokenize(state, startLine + 1, next);
    const end = state.push(close, 'div', -1);
    end.block = true;
    end.markup = token.markup;

    state.parentType = parent;
    state.lineMax = lineMax;
    state.line = next + (closed ? 1 : 0);
    return true;
  }

  md.block.ruler.before('fence', `callout_${name}`, rule, {
    alt: ['paragraph', 'reference', 'blockquote', 'list'],
  });
  md.renderer.rules[open] = (tokens, idx) => {
    const heading = tokens[idx]!.info || title;
    return (
      `<div class="qb-callout qb-callout-${name}">` +
      `<p class="qb-callout-title"><span class="qb-callout-icon" aria-hidden="true"></span>` +
      `${md.renderInline(heading)}</p>\n`
    );
  };
  md.renderer.rules[close] = () => '</div>\n';
}

export function calloutContainers(md: MarkdownRenderer): void {
  for (const callout of CALLOUTS) addCallout(md, callout);
}
