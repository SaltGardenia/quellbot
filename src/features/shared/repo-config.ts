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
import type { RepoGitHub } from '../../ports/index.ts';

type ConfigReader = Pick<RepoGitHub, 'getDefaultBranch' | 'fetchConfig'>;

/**
 * The default branch's config, or the defaults when the file is absent,
 * invalid or unreadable. An invalid file never switches a feature on.
 */
export async function defaultBranchConfig(github: ConfigReader, repoId: bigint): Promise<RepoConfig> {
  try {
    const raw = await github.fetchConfig(repoId, await github.getDefaultBranch(repoId));
    if (raw === null) return DEFAULT_CONFIG;
    const v = validateConfig(raw);
    return v.ok ? v.config : DEFAULT_CONFIG;
  } catch {
    return DEFAULT_CONFIG;
  }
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
