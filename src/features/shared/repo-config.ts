/**
 * The repository's `.github/quellbot.yml` as it stands on the default branch,
 * and the per-repository decisions the features read from it.
 *
 * Settings that decide who may spend the team's model budget, or whether a
 * feature runs at all, are read from the default branch only: only people
 * with write access can change it, while a pull request branch can say
 * anything.
 */
import { DEFAULT_CONFIG, type RepoConfig, validateConfig } from '../../config/schema.ts';
import { canTrigger } from '../../domain/types.ts';
import type { LaneId } from '../../lanes/index.ts';
import { modelForTier } from '../../lanes/model-catalog.ts';
import type { RepoGitHub } from '../../ports/index.ts';
import type { ConfigError } from '../../shared/errors.ts';

/**
 * The one rule for a setting both the console and the file can make: the
 * file on the default branch wins for its repository, and the console's value
 * applies when the file leaves the key out. The file is reviewed like code,
 * so a team that writes a choice down there gets it, and the console still
 * sets the default for every repository that does not.
 */
export function fileOverConsole<T>(fromFile: T | null, fromConsole: T): T {
  return fromFile ?? fromConsole;
}

/**
 * The model a plan and its build run on. `run.modelTier` names a Claude size,
 * so it only applies on the Claude lane; a Codex repository keeps the Codex
 * model chosen in the console.
 */
export function planAndBuildModel(config: RepoConfig, lane: LaneId, consoleModel: string): string {
  const fromFile = lane === 'claude' && config.run.modelTier ? modelForTier(config.run.modelTier) : null;
  return fileOverConsole(fromFile, consoleModel);
}

type ConfigReader = Pick<RepoGitHub, 'getDefaultBranch' | 'fetchConfig'>;

/** The defaults, plus the validation failure that produced them (if any). */
export interface LoadedConfig {
  config: RepoConfig;
  error: ConfigError | null;
}

/**
 * The default branch's config, or the defaults when the file is absent,
 * invalid or unreadable. An invalid file never switches a feature on; the
 * caller can pass `error` on to the user.
 */
export async function defaultBranchConfigResult(github: ConfigReader, repoId: bigint): Promise<LoadedConfig> {
  try {
    const raw = await github.fetchConfig(repoId, await github.getDefaultBranch(repoId));
    if (raw === null) return { config: DEFAULT_CONFIG, error: null };
    const v = validateConfig(raw);
    return v.ok ? { config: v.config, error: null } : { config: DEFAULT_CONFIG, error: v.error };
  } catch {
    return { config: DEFAULT_CONFIG, error: null };
  }
}

/**
 * The default branch's config, or the defaults when the file is absent,
 * invalid or unreadable. An invalid file never switches a feature on.
 */
export async function defaultBranchConfig(github: ConfigReader, repoId: bigint): Promise<RepoConfig> {
  return (await defaultBranchConfigResult(github, repoId)).config;
}

/**
 * Whether `login` may ask for an answer on a pull request (`/review`,
 * `/explain`, an @-mention). Each answer is a model call on the team's
 * credential, so by default it takes write, maintain or admin access, the
 * same as starting a run. A repository can open it to anyone who can comment
 * with `review.allowAnyCommenter` on its default branch. Fails closed: an
 * unreadable permission is not permission.
 */
export async function mayAsk(
  github: ConfigReader & Pick<RepoGitHub, 'resolveActorPermission'>,
  repoId: bigint,
  login: string,
): Promise<boolean> {
  if (!login) return false;
  const permitted = await github
    .resolveActorPermission(repoId, login)
    .then(canTrigger)
    .catch(() => false);
  if (permitted) return true;
  return (await defaultBranchConfig(github, repoId)).review.allowAnyCommenter;
}
