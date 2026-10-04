/**
 * The one path from the App's credentials to a client for a repository: mint
 * the App JWT, exchange it for an installation token, build the REST client.
 * Every GitHub read and write the server makes on an installation's behalf
 * goes through here, so there is a single place that knows how.
 */
import type { Clock, InstallationClients } from '../../ports/index.ts';
import { createInstallationToken, mintAppJwt } from './app-auth.ts';
import { RestGitHubClient } from './rest-client.ts';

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
      return { github: new RestGitHubClient({ owner, repo, token }) };
    },
    async cloneToken(installationId, repo) {
      return (await createInstallationToken(appJwt(), installationId, cloneTokenScope(repo))).token;
    },
  };
}

/**
 * What a runner's token may do: read the code of the one repository it works
 * on. The change a runner makes comes back to the control plane, which gates
 * it and writes it to GitHub with its own token, so the runner's token cannot
 * push, open a pull request, or reach any other repository.
 */
export function cloneTokenScope(repo: string): { repositories: string[]; permissions: { contents: 'read' } } {
  return { repositories: [repo], permissions: { contents: 'read' } };
}
