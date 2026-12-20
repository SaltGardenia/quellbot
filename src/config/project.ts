/**
 * Where the quellbot project lives, so the console can point people at it.
 *
 * One value, `QUELLBOT_REPO_URL`, with the upstream repository as the default.
 * A team running a fork sets it to their own repository and every link that
 * leads back to the project follows.
 */
import { readFileSync } from 'node:fs';

export const DEFAULT_REPO_URL = 'https://github.com/abdulmunimjemal/quellbot';

/**
 * The release this checkout is: `version` in package.json, which the Release
 * workflow bumps in the same commit it tags as `v<version>`.
 */
export const RELEASE_VERSION: string = (
  JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }
).version;

/**
 * The sandbox image published for this release. The Release workflow tags the
 * sandbox it builds from the tagged commit as `:v<version>`, so a server that
 * runs it by default always runs a sandbox that speaks its protocol, where
 * `:latest` follows main and can be ahead of the server or behind it.
 */
export const RELEASE_SANDBOX_IMAGE = `ghcr.io/abdulmunimjemal/quellbot-sandbox:v${RELEASE_VERSION}`;

/** The configured repository URL, without a trailing slash. */
export function repoUrlFrom(env: Record<string, string | undefined>): string {
  const v = env['QUELLBOT_REPO_URL']?.trim().replace(/\/+$/, '');
  return v || DEFAULT_REPO_URL;
}

/** The repository's issue tracker: where problems and requests go. */
export function issuesUrl(repoUrl: string): string {
  return `${repoUrl.replace(/\/+$/, '')}/issues`;
}
