/**
 * The two live GitHub reads the console makes: whether the App is installed
 * for an account, and what a pull request looks like right now.
 */
import { createInstallationToken, listInstallationRepos, listInstallations, mintAppJwt } from '../adapters/github/app-auth.ts';
import { RestGitHubClient } from '../adapters/github/rest-client.ts';
import type { PrState } from '../domain/types.ts';
import type { Clock } from '../ports/index.ts';
import type { TenantStore } from '../tenant/store.ts';
import type { InstallStatus } from '../console/types.ts';

export interface InstallStatusDeps {
  appId: string | undefined;
  privateKey: string;
  tenant: TenantStore;
  clock: Clock;
}

/**
 * A live check that the App is installed for a user's account.
 *
 * Every console page that needs the install state asks for it, and each check
 * costs three GitHub calls; a short memo keeps a page-refresh storm from
 * burning the App's rate limit for every account at once.
 */
export function createInstallCheck(deps: InstallStatusDeps): (login: string) => Promise<InstallStatus> {
  const memo = new Map<string, { at: number; p: Promise<InstallStatus> }>();
  return (login) => {
    const key = login.toLowerCase();
    const hit = memo.get(key);
    if (hit && deps.clock.now().getTime() - hit.at < 60_000) return hit.p;
    const p = checkInstall(deps, login);
    memo.set(key, { at: deps.clock.now().getTime(), p });
    p.catch(() => memo.delete(key));
    return p;
  };
}

async function checkInstall(deps: InstallStatusDeps, login: string): Promise<InstallStatus> {
  const { appId, privateKey, tenant, clock } = deps;
  if (!appId || !privateKey) return { installed: false, detail: 'This deployment has no GitHub App configured.' };
  try {
    const jwt = mintAppJwt(appId, privateKey, Math.floor(clock.now().getTime() / 1000));
    const installs = await listInstallations(jwt);
    const mine = installs.find((i) => i.account.login.toLowerCase() === login.toLowerCase());
    if (!mine) return { installed: false, detail: `The App isn't installed on @${login} yet. Click Install above. Note: quellbot currently binds to the account you sign in as; team/org installs are not yet reflected here.` };
    tenant.linkInstallation(mine.id, login);
    const it = await createInstallationToken(jwt, mine.id);
    const repos = await listInstallationRepos(it.token).catch(() => ({ repositories: [] }));
    // Order like GitHub: most recently pushed first, name as a stable tiebreak.
    const ordered = repos.repositories
      .slice()
      .sort((a, b) => (Date.parse(b.pushed_at ?? '') || 0) - (Date.parse(a.pushed_at ?? '') || 0) || a.full_name.localeCompare(b.full_name));
    const names = ordered.map((r) => r.full_name);
    return {
      installed: true,
      repoCount: names.length,
      repos: names,
      privateRepos: ordered.filter((r) => r.private).map((r) => r.full_name.toLowerCase()),
      detail: mine.repository_selection === 'all'
        ? `Installed on @${login} with access to all repositories.`
        : `Installed on @${login} · ${names.length} repo${names.length === 1 ? '' : 's'}: ${names.slice(0, 6).join(', ')}${names.length > 6 ? '…' : ''}`,
    };
  } catch (err) {
    return { installed: false, detail: `Could not check installation: ${(err as Error).message.slice(0, 120)}` };
  }
}

/**
 * What a pull request looks like on GitHub right now, for the console's own
 * re-check of the few rows it is about to render as "waiting on your review".
 *
 * Returning null (no App credentials, a 404 on a repo we lost access to, a rate
 * limit) means "we did not find out", which leaves the stored state alone: a
 * pull request genuinely waiting on someone is never hidden by a failed lookup.
 */
export function createPrStateLookup(deps: Omit<InstallStatusDeps, 'tenant'>): (pr: { installationId: bigint; repo: string; prNumber: number }) => Promise<PrState | null> {
  return async (pr) => {
    const { appId, privateKey, clock } = deps;
    if (!appId || !privateKey) return null;
    const [owner, repo] = pr.repo.split('/');
    if (!owner || !repo) return null;
    const jwt = mintAppJwt(appId, privateKey, Math.floor(clock.now().getTime() / 1000));
    const { token } = await createInstallationToken(jwt, Number(pr.installationId));
    const data = await new RestGitHubClient({ owner, repo, token }).getPullRequest(pr.prNumber);
    if (data.merged || data.merged_at) return 'merged';
    return data.state === 'closed' ? 'closed' : 'open';
  };
}
