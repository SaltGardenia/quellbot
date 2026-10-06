/**
 * The files a fix run hands back, and how the control plane reads them.
 *
 * A fix sandbox does not push. It posts the files it changed to the control
 * plane (see `sandbox/entrypoint.sh`), which validates the shape here, writes
 * them into a commit that no branch points at, runs the policy gate on that
 * commit's diff, and only then points the run's branch at it. Everything in
 * an upload is untrusted: a runner may be running an injected agent.
 */
import { matchAny } from '../../domain/glob.ts';
import { type FileChange, HARD_DENY } from '../../domain/policy.ts';
import type { FixFile, FixFileMode, FixUpload, StagedFile } from '../../ports/index.ts';
import { parseSandboxReport } from './run-report.ts';

/**
 * The largest upload accepted. The policy gate caps a change at 40 files and
 * 3000 lines, but an upload carries whole files, base64-encoded, so it needs
 * more room than the diff itself.
 */
export const FIX_UPLOAD_MAX_BYTES = 16_000_000;

/** More entries than this is not a fix, it is a malformed upload. */
const MAX_UPLOAD_ENTRIES = 1000;

const MODES = new Set<FixFileMode>(['100644', '100755', '120000', '160000']);
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * Whether a path is one git and GitHub accept as a file inside a repository:
 * relative, no empty, `.` or `..` segments, no `.git` directory, no NUL.
 */
function validPath(path: unknown): path is string {
  if (typeof path !== 'string' || path.length === 0 || path.length > 4096 || path.includes('\0')) return false;
  return path.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..' && seg.toLowerCase() !== '.git');
}

/**
 * Parse a posted upload: the files, plus what the run reported about itself
 * (its cost, usage, and why it stopped early). Null when it is not one
 * well-formed upload.
 */
export function parseFixUpload(raw: string): FixUpload | null {
  let body: { outcome?: unknown; files?: unknown };
  try {
    body = JSON.parse(raw) as typeof body;
  } catch {
    return null;
  }
  if (!body || typeof body !== 'object') return null;
  const report = parseSandboxReport(body as Record<string, unknown>);
  if (body.outcome === 'no_fix') return { outcome: 'no_fix', ...report };
  if (body.outcome !== 'fixed' || !Array.isArray(body.files) || body.files.length > MAX_UPLOAD_ENTRIES) return null;
  const files: FixFile[] = [];
  const seen = new Set<string>();
  for (const f of body.files as Array<Record<string, unknown>>) {
    if (!f || typeof f !== 'object' || !validPath(f['path']) || seen.has(f['path'])) return null;
    const path = f['path'];
    seen.add(path);
    const mode = f['mode'] as FixFileMode;
    if (!MODES.has(mode)) return null;
    if (f['deleted'] === true) {
      files.push({ path, deleted: true, mode });
    } else if (mode === '160000') {
      if (typeof f['sha'] !== 'string' || !OBJECT_ID.test(f['sha'])) return null;
      files.push({ path, deleted: false, mode, sha: f['sha'] });
    } else {
      if (typeof f['content'] !== 'string' || !BASE64.test(f['content'])) return null;
      const content = Buffer.from(f['content'], 'base64');
      files.push(mode === '120000' ? { path, deleted: false, mode, content } : { path, deleted: false, mode, content });
    }
  }
  return files.length ? { outcome: 'fixed', files, ...report } : { outcome: 'no_fix', ...report };
}

/** A change the gate refuses for its path or type alone, before any diff exists. */
function refusedChange(file: FixFile, why: { isSymlink?: boolean; isSubmodule?: boolean }): FileChange {
  return {
    path: file.path,
    additions: 0,
    deletions: 0,
    addedLines: [],
    isBinary: false,
    newSize: 'content' in file ? file.content.length : 0,
    isSymlink: why.isSymlink ?? false,
    isSubmodule: why.isSubmodule ?? false,
  };
}

/**
 * Split an upload into what may be written to GitHub as a staged commit and
 * what the gate refuses on sight: a new symlink or submodule, or a path on
 * the hard-deny list (workflows, CODEOWNERS and the rest). Those are never
 * written anywhere, not even into an unreferenced commit; they reach the gate
 * as changes so it blocks the run and says why.
 */
export function splitUpload(files: readonly FixFile[]): { stage: StagedFile[]; refused: FileChange[] } {
  const stage: StagedFile[] = [];
  const refused: FileChange[] = [];
  for (const f of files) {
    if (matchAny(HARD_DENY, f.path)) refused.push(refusedChange(f, {}));
    else if (f.deleted) stage.push(f);
    else if (f.mode === '120000') refused.push(refusedChange(f, { isSymlink: true }));
    else if (f.mode === '160000') refused.push(refusedChange(f, { isSubmodule: true }));
    else stage.push(f);
  }
  return { stage, refused };
}

/**
 * Placeholder changes for an upload too large to stage: one per file, enough
 * for the gate's file-count rule to block it without writing anything.
 */
export function unstagedChanges(files: readonly FixFile[]): FileChange[] {
  return files.map((f) => refusedChange(f, {}));
}
