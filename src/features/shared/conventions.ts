/**
 * A repository's own guide for coding agents, handed to the planner and the
 * reviewer as house rules. AGENTS.md is the shared, tool-neutral file, so it
 * wins; CLAUDE.md is the fallback. A repository whose CLAUDE.md only points at
 * AGENTS.md still gets the real rules this way.
 */
export const CONVENTION_FILES = ['AGENTS.md', 'CLAUDE.md'] as const;

/** Anything that can read a text file from the repository (null if absent). */
export interface FileReader {
  getFileText(path: string, ref?: string): Promise<string | null>;
}

/** The first convention file that exists and is not blank, or undefined. */
export async function loadConventions(github: FileReader, ref?: string): Promise<string | undefined> {
  for (const path of CONVENTION_FILES) {
    const text = await github.getFileText(path, ref);
    if (text && text.trim()) return text;
  }
  return undefined;
}
