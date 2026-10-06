/**
 * Deployment-level hard caps and config resolution. Repo config can only tune
 * limits DOWNWARD; anything above these ceilings is clamped (paths/size) or
 * rejected (budget, handled in schema.ts). Hard caps protect the deployer's
 * own wallet and repos regardless of what a repo config asks for.
 */
import { validateConfig, DEFAULT_CONFIG, type RepoConfig } from './schema.ts';
import type { ConfigError } from '../shared/errors.ts';

/** Immutable ceilings. Values here are the maximum a repo config may reach. */
export const HARD_CAPS = {
  maxChangedFiles: 40,
  maxChangedLines: 3000,
  maxBinaryBytes: 200 * 1024,
  perRunCapCents: 500,
  monthlyCapCents: 20_000,
  maxConcurrency: 4,
} as const;

export interface DeploymentDefaults {
  perRunCapCents: number;
  monthlyCapCents: number;
  maxConcurrency: number;
  /** The runaway guard: the most turns (model calls) a build may take. Plans and prompt runs take fewer. */
  maxModelCallsPerRun: number;
}

/** Read deployment defaults from env, clamped to the hard caps. */
export function deploymentDefaults(env: Readonly<Record<string, string | undefined>>): DeploymentDefaults {
  const num = (key: string, dflt: number, cap: number): number => {
    const raw = env[key];
    if (raw === undefined) return dflt;
    const v = Number.parseInt(raw, 10);
    if (!Number.isFinite(v) || v < 0) return dflt;
    return Math.min(v, cap);
  };
  return {
    perRunCapCents: num('DEFAULT_PER_RUN_CAP_CENTS', 100, HARD_CAPS.perRunCapCents), // deployment safety limit, not a user setting
    monthlyCapCents: num('DEFAULT_MONTHLY_CAP_CENTS', 2000, HARD_CAPS.monthlyCapCents),
    maxConcurrency: num('DEFAULT_MAX_CONCURRENCY', 1, HARD_CAPS.maxConcurrency),
    maxModelCallsPerRun: num('MAX_MODEL_CALLS_PER_RUN', 40, 1000),
  };
}

export type ResolveResult = { ok: true; config: RepoConfig } | { ok: false; error: ConfigError };

/**
 * Validate a raw config document (or absent => defaults). Returns a config
 * whose path/size limits are already clamped to the hard caps.
 */
export function resolveConfig(raw: unknown | null): ResolveResult {
  if (raw === null || raw === undefined) return { ok: true, config: structuredClone(DEFAULT_CONFIG) };
  const result = validateConfig(raw);
  if (!result.ok) return result;
  const config = result.config;
  config.paths.maxChangedFiles = Math.min(config.paths.maxChangedFiles, HARD_CAPS.maxChangedFiles);
  config.paths.maxChangedLines = Math.min(config.paths.maxChangedLines, HARD_CAPS.maxChangedLines);
  return { ok: true, config };
}
