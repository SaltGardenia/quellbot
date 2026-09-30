/**
 * The one path from the App's credentials to a client for a repository: mint
 * the App JWT, exchange it for an installation token, build the REST client.
 * Every GitHub read and write the server makes on an installation's behalf
 * goes through here, so there is a single place that knows how.
 */
import type { Clock, RepoGitHub } from '../../ports/index.ts';
import { createInstallationToken, mintAppJwt } from './app-auth.ts';
import { RestGitHubClient } from './rest-client.ts';

export interface InstallationClients {
  /** Whether the deployment has an App id and private key at all. */
  readonly configured: boolean;
  /** A fresh App JWT. Throws when the App is not configured. */
  appJwt(): string;
  /** A fresh installation access token, scoped to that installation's repositories. */
  installationToken(installationId: number): Promise<string>;
  /**
   * A client for one repository, authenticated as the installation, with the
   * token it was built from (a run clones with it).
   */
  forRepo(installationId: number, owner: string, repo: string): Promise<{ github: RepoGitHub; token: string }>;
}

export function createInstallationClients(opts: { appId: string | undefined; privateKey: string; clock: Clock }): InstallationClients {
  const { appId, privateKey, clock } = opts;
  const appJwt = (): string => {
    if (!appId || !privateKey) throw new Error('no GitHub App is configured');
    return mintAppJwt(appId, privateKey, Math.floor(clock.now().getTime() / 1000));
  };
  const installationToken = async (installationId: number): Promise<string> =>
    (await createInstallationToken(appJwt(), installationId)).token;
  return {
    configured: Boolean(appId && privateKey),
    appJwt,
    installationToken,
    async forRepo(installationId, owner, repo) {
      const token = await installationToken(installationId);
      return { github: new RestGitHubClient({ owner, repo, token }), token };
    },
  };
}
