/**
 * Small facts about the signed-in account that more than one page needs.
 */
import type { DashboardDeps } from './types.ts';
import { DEFAULT_REPO_URL, issuesUrl } from '../shared/project.ts';

/** Whether runs for this account have a Fly runner: its own, or the deployment's. */
export function hasRunner(deps: DashboardDeps, login: string): boolean {
  return Boolean(deps.tenant.accountFlyInfo(login)) || Boolean(deps.deploymentRunner);
}

/** Where the console sends someone with a problem: the project's GitHub Issues. */
export function reportIssueUrl(deps: DashboardDeps): string {
  return issuesUrl(deps.repoUrl ?? DEFAULT_REPO_URL);
}
