/**
 * Turning GitHub's per-file patches into the unified diff text a prompt reads.
 */
import type { CommitFile } from '../../ports/index.ts';

/**
 * Join per-file patches into one diff, each framed by a `--- file (...) ---`
 * header. The default cap is high: the reviewer chunks large diffs itself, so
 * this only guards against a pathological multi-megabyte diff (vendored trees,
 * generated lockfiles) rather than pre-truncating normal large PRs.
 */
export function collectDiff(files: readonly CommitFile[], cap = 2_000_000): string {
  let diff = '';
  for (const f of files) {
    if (f.patch) diff += `\n--- ${f.filename} (${f.status ?? 'modified'}, +${f.additions ?? 0} -${f.deletions ?? 0}) ---\n${f.patch}\n`;
    if (diff.length > cap) {
      diff += '\n… (diff truncated for review)\n';
      break;
    }
  }
  return diff;
}
