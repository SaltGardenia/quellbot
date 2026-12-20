/**
 * Repository configuration (`.github/quellbot.yml`) types, defaults, and a
 * dependency-free validator that mirrors docs/schemas/quellbot-config.schema.json.
 *
 * Invalid config fails safe: the caller refuses the run and comments the first
 * error. Values beyond hard bounds are validation errors, never
 * silently clamped here (clamping to deployment caps happens in resolve.ts).
 */
import { ConfigError } from '../shared/errors.ts';
import type { CredentialKind } from '../domain/types.ts';

/**
 * The writing styles a repository can pick with `comments.style`, each a file
 * in `prompts/styles/`. 'plain' (the default) keeps the house rule of no em
 * dashes; 'natural' sets no punctuation rule.
 */
export const COMMENT_STYLES = ['plain', 'natural'] as const;
export type CommentStyle = (typeof COMMENT_STYLES)[number];

/** One of a repository's own review rules (`review.rules` in quellbot.yml). */
export interface RepoReviewRule {
  /** Globs; the rule applies to a review that touches a file matching any of them. */
  paths: string[];
  /** What the reviewer should check in those files. */
  instructions: string;
}

/** Bounds on `review.rules`, mirrored in the JSON Schema. */
export const REVIEW_RULE_LIMITS = { rules: 20, paths: 20, glob: 300, instructions: 1000 } as const;

export interface RepoConfig {
  version: 1;
  issues: {
    labeling: {
      /**
       * Apply triage labels when an issue opens (never closes the issue). Null
       * when the file does not say, so the console's switch decides.
       */
      enabled: boolean | null;
      /** Extra guidance for the labeler: maintainer guidance, but fenced, since a PR branch can change it. */
      instructions: string;
    };
  };
  run: {
    baseBranch: string | null;
    /**
     * The Claude model size for plans and builds. Null when the file does not
     * say, so the model chosen in the console applies.
     */
    modelTier: 'sonnet' | 'opus' | null;
    budgetCents: number | null;
    timeoutMinutes: number;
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
    /** How much the review summary on a pull request says. */
    verbosity: 'quiet' | 'normal' | 'detailed';
    /** The writing rule for the text the model writes in quellbot's comments. */
    style: CommentStyle;
  };
  review: {
    /** Extra guidance for the reviewer: maintainer guidance, but fenced, since a PR branch can change it. */
    instructions: string;
    /** 'default' leaves the reviewer's own judgement; 'chill' suppresses nits; 'assertive' surfaces minor wins. */
    profile: 'default' | 'chill' | 'assertive';
    /** Glob paths excluded from PR review (lockfiles, generated code, vendored trees). */
    ignore: string[];
    /** When true, a blocker submits Request changes and a clean review submits Approve; false keeps every review a plain Comment. */
    verdicts: boolean;
    /**
     * Who may ask for an answer on a pull request (`/review`, `/explain`, an
     * @-mention). False: only people with write, maintain or admin access,
     * since every answer spends the team's model budget. True: anyone who
     * can comment. Read from the default branch only.
     */
    allowAnyCommenter: boolean;
    /**
     * The repository's own review rules, each for the files its globs match.
     * A review pass includes only the rules that match its files. Read from
     * the default branch only, and fenced as repository config.
     */
    rules: RepoReviewRule[];
  };
  releaseNotes: {
    /** Draft release notes when a release is published. */
    enabled: boolean;
  };
}

export const DEFAULT_CONFIG: RepoConfig = {
  version: 1,
  issues: {
    labeling: { enabled: null, instructions: '' },
  },
  run: {
    baseBranch: null,
    modelTier: null,
    budgetCents: null,
    timeoutMinutes: 15,
  },
  verify: { testCommands: [], setupCommands: [] },
  paths: { allow: [], deny: [], maxChangedFiles: 40, maxChangedLines: 3000 },
  comments: { verbosity: 'normal', style: 'plain' },
  review: { instructions: '', profile: 'default', ignore: [], verdicts: true, allowAnyCommenter: false, rules: [] },
  releaseNotes: { enabled: true },
};

/** A key that parsed fine but no longer does anything. Never fatal. */
export interface ConfigWarning {
  path: string;
  message: string;
}

export type ValidationResult = { ok: true; config: RepoConfig; warnings: ConfigWarning[] } | { ok: false; error: ConfigError };

type Raw = Record<string, unknown>;

function isObject(v: unknown): v is Raw {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function fail(path: string, message: string): { ok: false; error: ConfigError } {
  return { ok: false, error: new ConfigError(path, message) };
}

function intInRange(raw: Raw, key: string, path: string, min: number, max: number, dflt: number): number | ConfigError {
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

function stringArray(raw: Raw, key: string, path: string, max: number, maxLength?: number): string[] | ConfigError {
  const v = raw[key];
  if (v === undefined) return [];
  if (!Array.isArray(v) || !v.every((s) => typeof s === 'string')) {
    return new ConfigError(`${path}.${key}`, `must be an array of strings`);
  }
  if (v.length > max) return new ConfigError(`${path}.${key}`, `at most ${max} entries`);
  if (maxLength !== undefined && v.some((s: string) => s.length > maxLength)) {
    return new ConfigError(`${path}.${key}`, `each entry is at most ${maxLength} characters`);
  }
  return v as string[];
}

/** `review.rules`: a list of `{ paths, instructions }`, each bounded, with no other keys. */
function reviewRules(v: unknown): RepoReviewRule[] | ConfigError {
  const L = REVIEW_RULE_LIMITS;
  if (!Array.isArray(v)) return new ConfigError('review.rules', 'must be a list of { paths, instructions }');
  if (v.length > L.rules) return new ConfigError('review.rules', `at most ${L.rules} entries`);
  const out: RepoReviewRule[] = [];
  for (const [i, rule] of v.entries()) {
    const path = `review.rules[${i}]`;
    if (!isObject(rule)) return new ConfigError(path, 'must be a mapping with paths and instructions');
    const extra = Object.keys(rule).find((k) => k !== 'paths' && k !== 'instructions');
    if (extra) return new ConfigError(`${path}.${extra}`, 'is not a rule key (a rule has paths and instructions)');
    const paths = rule['paths'];
    if (
      !Array.isArray(paths) ||
      paths.length === 0 ||
      paths.length > L.paths ||
      !paths.every((p) => typeof p === 'string' && p.trim() !== '' && p.length <= L.glob)
    ) {
      return new ConfigError(`${path}.paths`, `must be a list of 1 to ${L.paths} globs, each up to ${L.glob} chars`);
    }
    const instructions = rule['instructions'];
    if (typeof instructions !== 'string' || !instructions.trim() || instructions.length > L.instructions) {
      return new ConfigError(`${path}.instructions`, `must be a non-empty string up to ${L.instructions} chars`);
    }
    out.push({ paths: paths as string[], instructions });
  }
  return out;
}

/**
 * Validate a parsed config object (already YAML/JSON-decoded). Absent sections
 * fall back to defaults, so a `{ version: 1 }` document is valid and yields
 * DEFAULT_CONFIG.
 */
export function validateConfig(input: unknown): ValidationResult {
  // The reader hands back a ConfigError for a file that would not parse.
  if (input instanceof ConfigError) return { ok: false, error: input };
  if (!isObject(input)) return fail('$', 'config root must be a mapping');
  if (input['version'] !== 1) return fail('version', 'must be exactly 1');

  const cfg: RepoConfig = structuredClone(DEFAULT_CONFIG);
  const warnings: ConfigWarning[] = [];
  const warn = (path: string, message: string): void => {
    warnings.push({ path, message });
  };
  // A retired key is IGNORED with a warning rather than rejected: hard-failing
  // would take a repo's whole config down (path policy, review settings) over
  // a key that no longer does anything, on an upgrade the maintainer did not
  // ask for. Its value is not checked either, for the same reason.
  const retired = (raw: Raw, section: string, keys: readonly string[], why: string): void => {
    for (const key of keys) {
      if (raw[key] !== undefined)
        warn(
          `${section}.${key}`,
          `no longer does anything and is ignored: ${why} Remove this key: it will become an error in a future release.`,
        );
    }
  };

  // trigger: every key here is retired. What starts work is the console's
  // decision (Triggers, and Repositories, Configure for one repository), made
  // where the routing reads it, before any file is fetched.
  if (input['trigger'] !== undefined) {
    const t = input['trigger'];
    if (!isObject(t)) return fail('trigger', 'must be a mapping');
    // `label`, `command` and `removeLabelOnPr` configured the label and `/fix`
    // triggers, which are gone.
    retired(
      t,
      'trigger',
      ['label', 'command', 'removeLabelOnPr'],
      'the fix-me label and the /fix command were replaced by the opening slugs set in the console and the /build command.',
    );
    // allowAuthorTrigger let an issue author without write access start a
    // run. That broke the one rule every run rests on (only someone with write
    // access starts work, and spends the team's budget), so it is gone.
    retired(
      t,
      'trigger',
      ['allowAuthorTrigger'],
      'only people with write access can start a run. A maintainer can start one on any issue by replying /build.',
    );
    retired(
      t,
      'trigger',
      ['slugs', 'slugTriggerEnabled'],
      'the opening slugs and their on/off switch are set under Triggers in the console, or Repositories, Configure for one repository.',
    );
    retired(t, 'trigger', ['strictLabelCheck'], 'labels no longer start work, so there is nothing to re-check.');
  }

  // issues
  if (input['issues'] !== undefined) {
    const i = input['issues'];
    if (!isObject(i)) return fail('issues', 'must be a mapping');
    retired(i, 'issues', ['autoBuild'], 'auto-build is set under Triggers in the console, or Repositories, Configure for one repository.');
    if (i['labeling'] !== undefined) {
      const l = i['labeling'];
      if (!isObject(l)) return fail('issues.labeling', 'must be a mapping');
      if (l['enabled'] !== undefined) {
        if (typeof l['enabled'] !== 'boolean') return fail('issues.labeling.enabled', 'must be a boolean');
        cfg.issues.labeling.enabled = l['enabled'];
      }
      if (l['instructions'] !== undefined) {
        if (typeof l['instructions'] !== 'string' || l['instructions'].length > 2000) {
          return fail('issues.labeling.instructions', 'must be a string of at most 2000 chars');
        }
        cfg.issues.labeling.instructions = l['instructions'];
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
    // Legacy. The per-run cap is no longer a setting anyone configures: the
    // per-run bound is a deployment safety limit. This key is still accepted so
    // a repository that already carries it does not start failing validation,
    // and it can only ever lower the bound, never raise it.
    if (r['budgetCents'] !== undefined) {
      const b = intInRange(r, 'budgetCents', 'run', 5, 500, 0);
      if (b instanceof ConfigError) return { ok: false, error: b };
      cfg.run.budgetCents = b;
    }
    const timeout = intInRange(r, 'timeoutMinutes', 'run', 2, 30, 15);
    if (timeout instanceof ConfigError) return { ok: false, error: timeout };
    cfg.run.timeoutMinutes = timeout;
    retired(r, 'run', ['strictBranches'], 'a re-run always replaces the earlier attempt on its quellbot/issue-N branch.');
  }

  // verify
  if (input['verify'] !== undefined) {
    const v = input['verify'];
    if (!isObject(v)) return fail('verify', 'must be a mapping');
    // These run in the sandbox and are quoted in the build prompt, so the
    // length the schema documents is enforced here too.
    const tc = stringArray(v, 'testCommands', 'verify', 5, 500);
    if (tc instanceof ConfigError) return { ok: false, error: tc };
    cfg.verify.testCommands = tc;
    const sc = stringArray(v, 'setupCommands', 'verify', 5, 500);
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
    if (c['style'] !== undefined) {
      if (!COMMENT_STYLES.includes(c['style'] as CommentStyle)) {
        return fail('comments.style', `must be ${COMMENT_STYLES.map((s) => `'${s}'`).join(' or ')}`);
      }
      cfg.comments.style = c['style'] as CommentStyle;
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
    if (rv['allowAnyCommenter'] !== undefined) {
      if (typeof rv['allowAnyCommenter'] !== 'boolean') return fail('review.allowAnyCommenter', 'must be a boolean');
      cfg.review.allowAnyCommenter = rv['allowAnyCommenter'];
    }
    if (rv['rules'] !== undefined) {
      const rules = reviewRules(rv['rules']);
      if (rules instanceof ConfigError) return { ok: false, error: rules };
      cfg.review.rules = rules;
    }
  }

  // release notes
  if (input['releaseNotes'] !== undefined) {
    const rn = input['releaseNotes'];
    if (!isObject(rn)) return fail('releaseNotes', 'must be a mapping');
    if (rn['enabled'] !== undefined) {
      if (typeof rn['enabled'] !== 'boolean') return fail('releaseNotes.enabled', 'must be a boolean');
      cfg.releaseNotes.enabled = rn['enabled'];
    }
  }

  return { ok: true, config: cfg, warnings };
}

/** Map the config tier to its Claude model id (the ids live in the model catalog). */
export { modelForTier } from '../lanes/model-catalog.ts';

export type { CredentialKind };
