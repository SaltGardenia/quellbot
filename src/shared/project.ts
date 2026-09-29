/**
 * Where the quellbot project lives, so the console can point people at it.
 *
 * One value, `QUELLBOT_REPO_URL`, with the upstream repository as the default.
 * A team running a fork sets it to their own repository and every link that
 * leads back to the project follows.
 */
export const DEFAULT_REPO_URL = 'https://github.com/abdulmunimjemal/quellbot';

/** The configured repository URL, without a trailing slash. */
export function repoUrlFrom(env: Record<string, string | undefined>): string {
  const v = env['QUELLBOT_REPO_URL']?.trim().replace(/\/+$/, '');
  return v || DEFAULT_REPO_URL;
}

/** The repository's issue tracker: where problems and requests go. */
export function issuesUrl(repoUrl: string): string {
  return `${repoUrl.replace(/\/+$/, '')}/issues`;
}
