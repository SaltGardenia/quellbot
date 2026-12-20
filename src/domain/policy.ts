/**
 * The diff policy gate. Deterministic code, not model
 * judgment, is what stands between an injected agent and the deployer's repo.
 *
 * Order matters: hard-deny paths are checked first and are NOT configurable
 * (a repo config cannot whitelist a workflow edit). Then config allow/deny,
 * size ceilings, and a secret scan over added lines.
 */
import { ANTHROPIC_KEY, OPENAI_KEY } from '../shared/redact.ts';
import { matchAny, matchGlob } from './glob.ts';

/** One changed file, as parsed from the agent's git bundle vs the base SHA. */
export interface FileChange {
  path: string;
  additions: number;
  deletions: number;
  /** Added lines, used for the secret scan. Empty for binary changes. */
  addedLines: readonly string[];
  isBinary: boolean;
  /** Byte size of the new blob (for the binary-size ceiling). */
  newSize: number;
  /** Newly-introduced symlink or gitlink (submodule) - always denied. */
  isSymlink: boolean;
  isSubmodule: boolean;
}

/** Effective size/path limits, already merged with deployment hard caps. */
export interface PolicyLimits {
  maxChangedFiles: number;
  maxChangedLines: number;
  maxBinaryBytes: number;
  allowPaths: readonly string[];
  denyPaths: readonly string[];
}

export type PolicyReason =
  | { rule: 'protected_path'; path: string }
  | { rule: 'denied_path'; path: string }
  | { rule: 'outside_allowlist'; path: string }
  | { rule: 'symlink'; path: string }
  | { rule: 'submodule'; path: string }
  | { rule: 'max_files'; limit: number; actual: number }
  | { rule: 'max_lines'; limit: number; actual: number }
  | { rule: 'binary_size'; path: string; limit: number; actual: number }
  | { rule: 'secret_detected'; path: string; line: number };

export type PolicyVerdict = { pass: true } | { pass: false; reasons: PolicyReason[] };

/**
 * Non-configurable hard-deny globs. CI/workflow definitions are the exact
 * thing an injected agent would attack, and are additionally blocked by not
 * holding the GitHub `workflows` permission (defense in depth).
 */
export const HARD_DENY: readonly string[] = [
  '.github/workflows/**',
  '.github/actions/**',
  'action.yml',
  'action.yaml',
  '.github/CODEOWNERS',
  'CODEOWNERS',
  'docs/CODEOWNERS',
  '.github/FUNDING.yml',
  '.gitmodules',
  '.git/**',
];

/** The branch a fix for this issue is published on. */
export function fixBranch(issueNumber: number): string {
  return `quellbot/issue-${issueNumber}`;
}

/**
 * Whether a gated result may be published on `branch`: only a branch under
 * `quellbot/`, and never the repository's default branch, whatever it is
 * called. The control plane is the only writer of branches, and this is the
 * check it makes before it moves one.
 */
export function isPublishableBranch(branch: string, defaultBranch: string): boolean {
  return /^quellbot\/[A-Za-z0-9._-]+$/.test(branch) && !branch.includes('..') && branch !== defaultBranch;
}

/** Secret-shaped patterns scanned over added lines. */
const SECRET_PATTERNS: readonly RegExp[] = [
  ANTHROPIC_KEY, // Anthropic key (subscription token, API key or any other type)
  /gh[pousr]_[A-Za-z0-9]{20,}/,
  /github_pat_[A-Za-z0-9_]{20,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /AKIA[0-9A-Z]{16}/, // AWS access key id
  /AIza[0-9A-Za-z_-]{35}/, // Google API key
  OPENAI_KEY, // OpenAI API key (project, service account, admin or legacy)
];

/**
 * Evaluate a diff against policy. Returns every reason it would block (not
 * just the first) so the failure comment can be complete.
 */
export function runPolicyGate(changes: readonly FileChange[], limits: PolicyLimits): PolicyVerdict {
  const reasons: PolicyReason[] = [];

  // Aggregate ceilings.
  if (changes.length > limits.maxChangedFiles) {
    reasons.push({ rule: 'max_files', limit: limits.maxChangedFiles, actual: changes.length });
  }
  const totalLines = changes.reduce((n, c) => n + c.additions + c.deletions, 0);
  if (totalLines > limits.maxChangedLines) {
    reasons.push({ rule: 'max_lines', limit: limits.maxChangedLines, actual: totalLines });
  }

  for (const change of changes) {
    // 1. Hard-deny paths (non-configurable).
    if (matchAny(HARD_DENY, change.path)) {
      reasons.push({ rule: 'protected_path', path: change.path });
      continue; // no further checks needed for a hard-denied file
    }
    // 2. Symlinks / submodules are never allowed to be introduced.
    if (change.isSymlink) reasons.push({ rule: 'symlink', path: change.path });
    if (change.isSubmodule) reasons.push({ rule: 'submodule', path: change.path });
    // 3. Config deny list.
    if (matchAny(limits.denyPaths, change.path)) {
      reasons.push({ rule: 'denied_path', path: change.path });
      continue;
    }
    // 4. Config allow list (empty allow list means "everything not denied").
    if (limits.allowPaths.length > 0 && !limits.allowPaths.some((g) => matchGlob(g, change.path))) {
      reasons.push({ rule: 'outside_allowlist', path: change.path });
      continue;
    }
    // 5. Binary size ceiling.
    if (change.isBinary && change.newSize > limits.maxBinaryBytes) {
      reasons.push({
        rule: 'binary_size',
        path: change.path,
        limit: limits.maxBinaryBytes,
        actual: change.newSize,
      });
    }
    // 6. Secret scan over added lines (the matched content is never recorded).
    change.addedLines.forEach((line, idx) => {
      if (SECRET_PATTERNS.some((re) => re.test(line))) {
        reasons.push({ rule: 'secret_detected', path: change.path, line: idx + 1 });
      }
    });
  }

  return reasons.length === 0 ? { pass: true } : { pass: false, reasons };
}
