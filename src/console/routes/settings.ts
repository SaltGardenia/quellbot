/**
 * Settings: the account's model defaults, triggers, review, CI triage and
 * budget, and the per-repository overrides.
 */
import type { Route, SignedInCtx } from '../http.ts';
import type { DashboardDeps } from '../types.ts';
import type { CredentialKind } from '../../domain/types.ts';
import { empty, isXhr, redirect, safeAppPath, text, withParam } from '../http.ts';
import { DEFAULT_ACCOUNT_TRIGGERS } from '../../tenant/store.ts';
import { effortProblem, modelIdProblem } from '../../lanes/model-catalog.ts';

/**
 * The repos (lowercased "owner/repo") the signed-in account actually has the
 * quellbot App installed on. Repo-settings writes are gated on this so one user
 * can never configure, disable, or plant a credential/env on another tenant's
 * repo. Fails CLOSED (owns nothing) if the live install check errors.
 */
async function ownedRepos(deps: DashboardDeps, account: string): Promise<Set<string>> {
  try {
    const inst = await deps.verifyInstall(account);
    return new Set((inst.repos ?? []).map((r) => r.toLowerCase()));
  } catch {
    return new Set();
  }
}

/**
 * The first reason a form's model and effort fields cannot be saved, or null
 * when they all can. Each field is checked against its own lane, and a field
 * the form did not carry is not checked, because it is not being written.
 */
function modelFieldsProblem(f: {
  model?: string | undefined;
  codexModel?: string | undefined;
  effort?: string | undefined;
}): string | null {
  return (
    modelIdProblem('claude', (f.model ?? '').trim()) ??
    modelIdProblem('codex', (f.codexModel ?? '').trim()) ??
    effortProblem((f.effort ?? '').trim())
  );
}

/**
 * The account's model defaults have ONE writer, because they are one
 * setting: a model only means anything on the lane it belongs to. Both the
 * page that calls this "Default model" and the page that calls it "Model
 * lane" post the same four fields here, so there is nowhere for two copies
 * of them to drift apart. Each field is only written when the form carried
 * it, so a form offering a subset can never read as "clear the rest".
 */
async function saveModelDefaults({ res, deps, account, body }: SignedInCtx): Promise<void> {
  // Back to whichever page this was posted from, rather than always to
  // Connections: saving from Repositories used to bounce the user away.
  const back = safeAppPath(body['to']) ?? '/app/connections';
  // Refuse the whole form, not just the bad field, so a save never half lands.
  const problem = modelFieldsProblem({ model: body['model'], codexModel: body['codexModel'], effort: body['codexEffort'] });
  if (problem) {
    redirect(res, withParam(back, 'lane=bad&msg=' + encodeURIComponent(problem)));
    return;
  }
  if (body['defaultLane'] !== undefined) await deps.tenant.setDefaultLane(account, body['defaultLane'] === 'codex' ? 'codex' : 'claude');
  if (body['model'] !== undefined) await deps.tenant.setAccountModel(account, (body['model'] ?? '').trim() || null);
  if (body['codexModel'] !== undefined || body['codexEffort'] !== undefined) {
    // The store writes both codex fields at once, so a field the form did not
    // carry is written back as it is, never as a blank.
    const acct = deps.tenant.getAccount(account);
    const field = (key: string, current: string | undefined): string | null =>
      body[key] === undefined ? (current ?? null) : body[key]!.trim() || null;
    await deps.tenant.setCodexDefaults(account, field('codexModel', acct?.codexModel), field('codexEffort', acct?.codexEffort));
  }
  redirect(res, withParam(back, 'lane=ok'));
}

/**
 * Refuse a repository form. The modal posts with fetch and shows the message
 * itself; a plain form post lands back on Repositories with it in the banner.
 */
function refuseRepo({ req, res }: SignedInCtx, status: number, message: string): void {
  if (isXhr(req)) text(res, status, message);
  else redirect(res, '/app/repositories?repo=bad&msg=' + encodeURIComponent(message));
}

async function saveRepo(ctx: SignedInCtx): Promise<void> {
  const { req, res, deps, account, body } = ctx;
  const repo = (body['repo'] ?? '').trim();
  if (!repo.includes('/')) {
    refuseRepo(ctx, 400, 'Repository must be in owner/repo form.');
    return;
  }
  // Only ever write settings for a repo this account owns (App installed on it).
  if (!(await ownedRepos(deps, account)).has(repo.toLowerCase())) {
    refuseRepo(ctx, 403, 'You can only configure repositories the quellbot App is installed on for your account.');
    return;
  }
  const problem = modelFieldsProblem({ model: body['model'], codexModel: body['codexModel'], effort: body['effort'] });
  if (problem) {
    refuseRepo(ctx, 400, problem);
    return;
  }
  const patch: Record<string, unknown> = { accountLogin: account };
  // A model is saved against its own lane, so switching lanes can never
  // hand a Claude id to codex (or the reverse).
  const model = (body['model'] ?? '').trim();
  patch['model'] = model || undefined; // '' = inherit account/platform default
  const codexModel = (body['codexModel'] ?? '').trim();
  patch['codexModel'] = codexModel || undefined;
  const lane = body['lane'];
  patch['lane'] = lane === 'codex' || lane === 'claude' ? lane : undefined; // '' = inherit account default lane
  const effort = (body['effort'] ?? '').trim();
  patch['effort'] = effort || undefined;
  // Blank means "inherit the account default", so an empty box clears the
  // override rather than configuring the repo with no triggers at all.
  const slugs = (body['triggerSlugs'] ?? '')
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 10);
  patch['trigger'] = slugs.length ? { slugs } : undefined;
  const ab = (body['autoBuild'] ?? '').trim();
  patch['autoBuild'] = ab === 'on' ? true : ab === 'off' ? false : undefined;
  // A form without the field keeps the saved env; a blank field clears it.
  const envRaw = body['env'];
  if (envRaw !== undefined) {
    const env: Record<string, string> = {};
    for (const line of envRaw.split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
      if (m) env[m[1]!] = m[2]!.trim();
    }
    patch['env'] = Object.keys(env).length ? env : undefined;
  }
  await deps.tenant.setRepoSettings(repo, patch);
  const repoSecret = body['repoSecret']?.trim();
  if (repoSecret) {
    const k = (body['repoKind'] === 'anthropic_api_key' ? 'anthropic_api_key' : 'claude_oauth_token') as CredentialKind;
    await deps.tenant.setRepoCredential(repo, k, repoSecret);
  }
  if (isXhr(req)) empty(res, 204);
  else redirect(res, '/app/repositories?repo=ok');
}

async function setRepoEnabled({ req, res, deps, account, body }: SignedInCtx): Promise<void> {
  const repo = (body['repo'] ?? '').trim();
  const enabled = body['enabled'] === 'true';
  if (repo.includes('/')) {
    // Only ever toggle a repo this account owns (App installed on it).
    if (!(await ownedRepos(deps, account)).has(repo.toLowerCase())) {
      if (isXhr(req)) empty(res, 403);
      else redirect(res, '/app/repositories');
      return;
    }
    await deps.tenant.setRepoSettings(repo, { enabled, accountLogin: account });
  }
  if (isXhr(req)) empty(res, 204);
  else redirect(res, '/app/repositories');
}

async function setReposEnabled({ req, res, deps, account, body }: SignedInCtx): Promise<void> {
  const enabled = body['enabled'] === 'true';
  const repos = (body['repos'] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((r) => r.includes('/'));
  // Only ever toggle repos this account owns (App installed on them).
  const owned = await ownedRepos(deps, account);
  for (const r of repos) if (owned.has(r.toLowerCase())) await deps.tenant.setRepoSettings(r, { enabled, accountLogin: account });
  if (isXhr(req)) empty(res, 204);
  else redirect(res, '/app/repositories');
}

async function savePrReview({ res, deps, account, body }: SignedInCtx): Promise<void> {
  const on = body['on'] === 'on';
  const maxAdds = Math.max(100, Number.parseInt(body['maxAdds'] ?? '', 10) || 7000);
  await deps.tenant.setPrReview(account, on, maxAdds);
  redirect(res, '/app/triggers?saved=1');
}

async function saveCiTriage({ res, deps, account, body }: SignedInCtx): Promise<void> {
  await deps.tenant.setCiTriage(account, body['on'] === 'on');
  redirect(res, '/app/triggers?saved=1');
}

async function saveBudget({ res, deps, account, body }: SignedInCtx): Promise<void> {
  const toCents = (v?: string): number | null | undefined => {
    if (v === undefined) return undefined; // not on the form: leave unchanged
    const t = v.trim();
    if (!t) return null; // blank clears back to the deployment default
    // Number(), not parseFloat: the whole string must be a number, so
    // "10oops" is refused rather than read as 10.
    const n = Number(t);
    const cents = Math.round(n * 100);
    return n >= 0 && Number.isSafeInteger(cents) ? cents : undefined; // invalid = leave unchanged
  };
  const patch: { monthlyCapCents?: number | null } = {};
  const m = toCents(body['monthlyCap']);
  if (m !== undefined) patch.monthlyCapCents = m;
  await deps.tenant.setBudget(account, patch);
  redirect(res, '/app/usage?saved=1');
}

async function saveTriggers({ res, deps, account, body }: SignedInCtx): Promise<void> {
  // The slug box is one-per-line. An empty list would silently disable
  // auto-triggering while the toggle still said "on", so it falls back to
  // the defaults; turning it off is what the toggle is for.
  const slugs = (body['slugs'] ?? '')
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 10);
  await deps.tenant.setAccountTriggers(account, {
    slugOn: body['slugOn'] === 'on',
    slugs: slugs.length ? slugs : [...DEFAULT_ACCOUNT_TRIGGERS.slugs],
    autoBuild: body['autoBuild'] === 'on',
    labelingOn: body['labelingOn'] === 'on',
  });
  redirect(res, '/app/triggers?saved=1');
}

export const SETTINGS_ROUTES: ReadonlyArray<Route<SignedInCtx>> = [
  { method: 'POST', path: '/app/api/lane', handle: saveModelDefaults },
  { method: 'POST', path: '/app/api/repo', handle: saveRepo },
  { method: 'POST', path: '/app/api/repo/enabled', handle: setRepoEnabled },
  { method: 'POST', path: '/app/api/repo/bulk-enabled', handle: setReposEnabled },
  { method: 'POST', path: '/app/api/prreview', handle: savePrReview },
  { method: 'POST', path: '/app/api/ci', handle: saveCiTriage },
  { method: 'POST', path: '/app/api/budget', handle: saveBudget },
  { method: 'POST', path: '/app/api/triggers', handle: saveTriggers },
];
