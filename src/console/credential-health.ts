/**
 * Whether a connected model credential still works, judged by what runs found.
 *
 * Connecting a credential verifies it once. It can stop working afterwards
 * (expired, revoked), and the first to find out is a run, which raises a
 * `credential_invalid` alert. This reads those alerts back, so the Connections
 * page does not keep saying "Connected" about a credential the provider
 * refuses.
 */
import type { Alert } from '../ports/index.ts';
import type { DashboardDeps, RunRow } from './types.ts';

type Lane = 'claude' | 'codex';

/** When the provider last refused the account's credential, by lane. Absent while nothing says it was. */
export type RejectedCredentials = Partial<Record<Lane, Date>>;

/**
 * The account credentials a run was stopped for and that nothing has cleared
 * since. Two things clear one: connecting a credential again (which verifies
 * it first), and a later run on the same lane that the model answered.
 * Dismissing the alert does not: that says it was read, not fixed.
 */
export async function rejectedCredentials(deps: DashboardDeps, login: string): Promise<RejectedCredentials> {
  const connectedAt: Partial<Record<Lane, Date | undefined>> = {
    claude: deps.tenant.accountCredentialInfo(login)?.updatedAt,
    codex: deps.tenant.accountCodexCredentialInfo(login)?.updatedAt,
  };
  const oldest = Math.min(...Object.values(connectedAt).map((d) => d?.getTime() ?? Infinity));
  const alerts = (await deps.alerts.list(login).catch((): Alert[] => [])).filter(
    (a) => a.type === 'credential_invalid' && a.createdAt.getTime() > oldest,
  );
  if (!alerts.length) return {};

  // The feed says which model a stopped run used, when it started, and whether
  // a later one got an answer.
  const rows = await deps.data
    .runs(login, { filter: 'all', limit: 100 })
    .then((p) => p.rows)
    .catch((): RunRow[] => []);
  const accountLane: Lane = deps.tenant.getAccount(login)?.defaultLane === 'codex' ? 'codex' : 'claude';
  const laneOf = (repo: string | undefined, model: string | undefined): Lane => {
    if (model) return model.startsWith('claude-') ? 'claude' : 'codex';
    return (repo ? deps.tenant.getRepoSettings(repo).lane : undefined) ?? accountLane;
  };
  /** A repository with its own Claude credential says nothing about the account's. */
  const usesAccountCredential = (repo: string | undefined, lane: Lane): boolean =>
    lane === 'codex' || !repo || !deps.tenant.getRepoSettings(repo).credential;

  const out: RejectedCredentials = {};
  for (const a of alerts) {
    const run = a.runId ? rows.find((r) => r.id === a.runId) : undefined;
    const lane = laneOf(a.repo, run?.model);
    const since = connectedAt[lane];
    if (out[lane] || !since || !usesAccountCredential(a.repo, lane)) continue;
    // A run that started on the previous credential says nothing about this one.
    if ((run ? new Date(run.createdAt) : a.createdAt) <= since) continue;
    const answeredSince = rows.some(
      (r) => new Date(r.createdAt) > a.createdAt && laneOf(r.repo, r.model) === lane && usesAccountCredential(r.repo, lane) && answered(r),
    );
    if (!answeredSince) out[lane] = a.createdAt;
  }
  return out;
}

/**
 * Whether the model answered in a feed row. Reviews, replies and triage are
 * only recorded once they have an answer; a fix run is when it cost something
 * or opened a pull request.
 */
function answered(r: RunRow): boolean {
  return Boolean(r.kind) || r.costCents > 0 || r.status === 'pr_opened';
}
