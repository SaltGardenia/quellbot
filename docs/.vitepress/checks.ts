/**
 * Two things an upgrade could undo without an error. Both stop the docs build,
 * which CI runs on every pull request.
 */

/** The code block backgrounds in theme/style.css. */
const CODE_BACKGROUND = { light: '#efeee9', dark: '#141413' } as const;
const LEAST_CONTRAST = 4.5;

const channels = (hex: string): number[] => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));

/** WCAG relative luminance. */
function luminance(rgb: number[]): number {
  const [r, g, b] = rgb.map((c) => (c / 255 <= 0.03928 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

/** WCAG contrast of a text colour, which may carry an alpha, on a solid background. */
export function contrast(color: string, background: string): number {
  const alpha = color.length === 9 ? Number.parseInt(color.slice(7), 16) / 255 : 1;
  const behind = channels(background);
  const text = luminance(channels(color).map((c, i) => c * alpha + behind[i]! * (1 - alpha)));
  const back = luminance(behind);
  return (Math.max(text, back) + 0.05) / (Math.min(text, back) + 0.05);
}

/** Code colours too faint to read, such as after a theme update renamed one that READABLE_CODE replaces. */
export function assertReadableCode(html: string, page: string): void {
  for (const [, theme, color] of html.matchAll(/--shiki-(light|dark):(#[0-9a-f]{8}|#[0-9a-f]{6})\b/gi)) {
    const ratio = contrast(color!, CODE_BACKGROUND[theme as 'light' | 'dark']);
    if (ratio < LEAST_CONTRAST)
      throw new Error(`${page}: ${theme} code colour ${color} has a contrast of ${ratio.toFixed(2)}. Add it to READABLE_CODE in config.mts.`);
  }
}

/** Our diagram component is wired in by an alias on the plugin's file name. */
export function assertOwnDiagrams(pagesWithDiagrams: number): void {
  if (pagesWithDiagrams === 0)
    throw new Error("No page uses theme/components/Mermaid.vue. Did vitepress-plugin-mermaid rename the file that config.mts replaces?");
}
