/**
 * Repository configuration (`.github/quellbot.yml`) types, defaults, and a
 * dependency-free validator that mirrors contracts/quellbot-config.schema.json.
 *
 * Invalid config fails safe: the caller refuses the run and comments the first
 * error (FR-011). Values beyond hard bounds are validation errors, never
 * silently clamped here (clamping to deployment caps happens in resolve.ts).
 */
import { ConfigError } from '../shared/errors.ts';
import type { CredentialKind } from '../domain/types.ts';

export interface RepoConfig {
  version: 1;
  trigger: {
    label: string;
    command: string;
    slugs: string[];
    allowAuthorTrigger: boolean;
    removeLabelOnPr: boolean;
    strictLabelCheck: boolean;
  };
  run: {
    baseBranch: string | null;
    modelTier: 'sonnet' | 'opus';
    budgetCents: number | null;
    timeoutMinutes: number;
    strictBranches: boolean;
  };
  verify: {
    testCommands: string[];
    setupCommands: string[];
  };
  paths: {
    allow: string[];
    deny: string[];
    maxChangedFiles: number;
    maxChangedLines: number;
  };
  comments: {
    verbosity: 'quiet' | 'normal' | 'detailed';
  };
  review: {
    /** Extra guidance appended to the reviewer prompt (untrusted; treated as data). */
    instructions: string;
    /** 'default' leaves the reviewer's own judgement; 'chill' suppresses nits; 'assertive' surfaces minor wins. */
    profile: 'default' | 'chill' | 'assertive';
    /** Glob paths excluded from PR review (lockfiles, generated code, vendored trees). */
    ignore: string[];
    /** When true, a blocker submits Request changes and a clean review submits Approve; false keeps every review a plain Comment. */
    verdicts: boolean;
  };
}

export const DEFAULT_CONFIG: RepoConfig = {
  version: 1,
  trigger: {
    label: 'fix-me',
    command: '/fix',
    slugs: ['fix:'],
    allowAuthorTrigger: false,
    removeLabelOnPr: true,
    strictLabelCheck: false,
  },
  run: {
    baseBranch: null,
    modelTier: 'sonnet',
    budgetCents: null,
    timeoutMinutes: 15,
    strictBranches: false,
  },
  verify: { testCommands: [], setupCommands: [] },
  paths: { allow: [], deny: [], maxChangedFiles: 40, maxChangedLines: 3000 },
  comments: { verbosity: 'normal' },
  review: { instructions: '', profile: 'default', ignore: [], verdicts: true },
};

export type ValidationResult =
  | { ok: true; config: RepoConfig }
  | { ok: false; error: ConfigError };

type Raw = Record<string, unknown>;

function isObject(v: unknown): v is Raw {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function fail(path: string, message: string): { ok: false; error: ConfigError } {
  return { ok: false, error: new ConfigError(path, message) };
}

function intInRange(
  raw: Raw,
  key: string,
  path: string,
  min: number,
  max: number,
  dflt: number,
): number | ConfigError {
  const v = raw[key];
  if (v === undefined) return dflt;
  if (typeof v !== 'number' || !Number.isInteger(v)) {
    return new ConfigError(`${path}.${key}`, `must be an integer`);
  }
  if (v < min || v > max) {
    return new ConfigError(`${path}.${key}`, `must be between ${min} and ${max}`);
  }
  return v;
}

function stringArray(raw: Raw, key: string, path: string, max: number): string[] | ConfigError {
  const v = raw[key];
  if (v === undefined) return [];
  if (!Array.isArray(v) || !v.every((s) => typeof s === 'string')) {
    return new ConfigError(`${path}.${key}`, `must be an array of strings`);
  }
  if (v.length > max) return new ConfigError(`${path}.${key}`, `at most ${max} entries`);
  return v as string[];
}

/**
 * Validate a parsed config object (already YAML/JSON-decoded). Absent sections
 * fall back to defaults, so a `{ version: 1 }` document is valid and yields
 * DEFAULT_CONFIG.
 */
export function validateConfig(input: unknown): ValidationResult {
  if (!isObject(input)) return fail('$', 'config root must be a mapping');
  if (input['version'] !== 1) return fail('version', 'must be exactly 1');

  const cfg: RepoConfig = structuredClone(DEFAULT_CONFIG);

  // trigger
  if (input['trigger'] !== undefined) {
    const t = input['trigger'];
    if (!isObject(t)) return fail('trigger', 'must be a mapping');
    if (t['label'] !== undefined) {
      if (typeof t['label'] !== 'string' || t['label'].length < 1 || t['label'].length > 50) {
        return fail('trigger.label', 'must be a string of 1-50 chars');
      }
      cfg.trigger.label = t['label'];
    }
    if (t['command'] !== undefined) {
      if (typeof t['command'] !== 'string' || !/^\/[a-z][a-z0-9-]{0,20}$/.test(t['command'])) {
        return fail('trigger.command', 'must match /^\\/[a-z][a-z0-9-]{0,20}$/');
      }
      cfg.trigger.command = t['command'];
    }
    const slugs = stringArray(t, 'slugs', 'trigger', 5);
    if (slugs instanceof ConfigError) return { ok: false, error: slugs };
    if (t['slugs'] !== undefined) cfg.trigger.slugs = slugs;
    for (const b of ['allowAuthorTrigger', 'removeLabelOnPr', 'strictLabelCheck'] as const) {
      if (t[b] !== undefined) {
        if (typeof t[b] !== 'boolean') return fail(`trigger.${b}`, 'must be a boolean');
        cfg.trigger[b] = t[b];
      }
    }
  }

  // run
  if (input['run'] !== undefined) {
    const r = input['run'];
    if (!isObject(r)) return fail('run', 'must be a mapping');
    if (r['baseBranch'] !== undefined) {
      if (typeof r['baseBranch'] !== 'string' || r['baseBranch'].length > 200) {
        return fail('run.baseBranch', 'must be a string up to 200 chars');
      }
      cfg.run.baseBranch = r['baseBranch'];
    }
    if (r['modelTier'] !== undefined) {
      if (r['modelTier'] !== 'sonnet' && r['modelTier'] !== 'opus') {
        return fail('run.modelTier', "must be 'sonnet' or 'opus'");
      }
      cfg.run.modelTier = r['modelTier'];
    }
    if (r['budgetCents'] !== undefined) {
      const b = intInRange(r, 'budgetCents', 'run', 5, 500, 0);
      if (b instanceof ConfigError) return { ok: false, error: b };
      cfg.run.budgetCents = b;
    }
    const timeout = intInRange(r, 'timeoutMinutes', 'run', 2, 30, 15);
    if (timeout instanceof ConfigError) return { ok: false, error: timeout };
    cfg.run.timeoutMinutes = timeout;
    if (r['strictBranches'] !== undefined) {
      if (typeof r['strictBranches'] !== 'boolean') return fail('run.strictBranches', 'must be a boolean');
      cfg.run.strictBranches = r['strictBranches'];
    }
  }

  // verify
  if (input['verify'] !== undefined) {
    const v = input['verify'];
    if (!isObject(v)) return fail('verify', 'must be a mapping');
    const tc = stringArray(v, 'testCommands', 'verify', 5);
    if (tc instanceof ConfigError) return { ok: false, error: tc };
    cfg.verify.testCommands = tc;
    const sc = stringArray(v, 'setupCommands', 'verify', 5);
    if (sc instanceof ConfigError) return { ok: false, error: sc };
    cfg.verify.setupCommands = sc;
  }

  // paths
  if (input['paths'] !== undefined) {
    const p = input['paths'];
    if (!isObject(p)) return fail('paths', 'must be a mapping');
    const allow = stringArray(p, 'allow', 'paths', 50);
    if (allow instanceof ConfigError) return { ok: false, error: allow };
    cfg.paths.allow = allow;
    const deny = stringArray(p, 'deny', 'paths', 50);
    if (deny instanceof ConfigError) return { ok: false, error: deny };
    cfg.paths.deny = deny;
    const mf = intInRange(p, 'maxChangedFiles', 'paths', 1, 40, 40);
    if (mf instanceof ConfigError) return { ok: false, error: mf };
    cfg.paths.maxChangedFiles = mf;
    const ml = intInRange(p, 'maxChangedLines', 'paths', 10, 3000, 3000);
    if (ml instanceof ConfigError) return { ok: false, error: ml };
    cfg.paths.maxChangedLines = ml;
  }

  // comments
  if (input['comments'] !== undefined) {
    const c = input['comments'];
    if (!isObject(c)) return fail('comments', 'must be a mapping');
    if (c['verbosity'] !== undefined) {
      if (!['quiet', 'normal', 'detailed'].includes(c['verbosity'] as string)) {
        return fail('comments.verbosity', "must be 'quiet', 'normal', or 'detailed'");
      }
      cfg.comments.verbosity = c['verbosity'] as RepoConfig['comments']['verbosity'];
    }
  }

  // review
  if (input['review'] !== undefined) {
    const rv = input['review'];
    if (!isObject(rv)) return fail('review', 'must be a mapping');
    if (rv['instructions'] !== undefined) {
      if (typeof rv['instructions'] !== 'string' || rv['instructions'].length > 2000) {
        return fail('review.instructions', 'must be a string up to 2000 chars');
      }
      cfg.review.instructions = rv['instructions'];
    }
    if (rv['profile'] !== undefined) {
      if (!['default', 'chill', 'assertive'].includes(rv['profile'] as string)) {
        return fail('review.profile', "must be 'default', 'chill', or 'assertive'");
      }
      cfg.review.profile = rv['profile'] as RepoConfig['review']['profile'];
    }
    const ignore = stringArray(rv, 'ignore', 'review', 50);
    if (ignore instanceof ConfigError) return { ok: false, error: ignore };
    cfg.review.ignore = ignore;
    if (rv['verdicts'] !== undefined) {
      if (typeof rv['verdicts'] !== 'boolean') return fail('review.verdicts', 'must be a boolean');
      cfg.review.verdicts = rv['verdicts'];
    }
  }

  return { ok: true, config: cfg };
}

/** Map the config tier to the credential-independent model tier string. */
export function modelForTier(tier: 'sonnet' | 'opus'): string {
  return tier === 'opus' ? 'claude-opus-5' : 'claude-sonnet-5';
}

export type { CredentialKind };
