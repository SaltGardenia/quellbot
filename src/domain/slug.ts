/**
 * Trigger-slug detection (FR-032, D3/D5). A run starts when a new issue's
 * title starts with a configured slug, or when any line of its body starts
 * with one. Line-start (not substring) matching in the body prevents
 * mid-sentence false positives like "we should not fix: anything yet".
 */

export interface SlugMatch {
  slug: string;
  where: 'title' | 'body';
}

/** Case-insensitive; leading whitespace on a body line is allowed. */
export function detectSlugTrigger(
  title: string,
  body: string | null | undefined,
  slugs: readonly string[],
): SlugMatch | null {
  const normalizedSlugs = slugs.map((s) => s.toLowerCase()).filter((s) => s.length > 0);
  if (normalizedSlugs.length === 0) return null;

  const titleLower = title.trimStart().toLowerCase();
  for (const slug of normalizedSlugs) {
    if (titleLower.startsWith(slug)) return { slug, where: 'title' };
  }

  if (body) {
    for (const rawLine of body.split(/\r?\n/)) {
      const line = rawLine.trimStart().toLowerCase();
      for (const slug of normalizedSlugs) {
        if (line.startsWith(slug)) return { slug, where: 'body' };
      }
    }
  }

  return null;
}
