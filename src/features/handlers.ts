/**
 * The webhook work handlers: build (plan, then fix), review, replies, CI
 * triage, release notes and issue labels. Each is built from a deps object
 * rather than module globals, so none of them needs a running server.
 */
import { mintAppJwt, createInstallationToken } from '../adapters/github/app-auth.ts';
import { RestGitHubClient } from '../adapters/github/rest-client.ts';
import { FlyMachinesRunner } from '../adapters/runner/fly-machines.ts';
import { flyPromptEngineRun } from '../adapters/runner/prompt-runner.ts';
import { DEFAULT_CONFIG, validateConfig } from '../config/schema.ts';
import { matchAny } from '../domain/glob.ts';
import { canTrigger } from '../domain/types.ts';
import { executeRun } from '../orchestrator/run.ts';
import { evaluateTrigger, monthKey } from '../orchestrator/trigger.ts';
import type { ActivityKind, CredentialProvider, RunnerBackend, TriggerSource } from '../ports/index.ts';
import { renderPrompt } from '../prompts/index.ts';
import { acknowledgeRun, replyAlreadyRunning } from '../server/trigger-ack.ts';
import { analyzeCiFailure, renderCiComment } from '../shared/ci.ts';
import { loadConventions } from '../shared/conventions.ts';
import { computeCostCents, isPriced } from '../shared/cost.ts';
import type { EngineCred, EngineRun } from '../shared/engine-types.ts';
import type { LaneId } from '../shared/lane.ts';
import { defaultModel } from '../shared/model-catalog.ts';
import { findPlan, isQuellbotComment, PLAN_SYSTEM_PROMPT, planUserPrompt, renderPlanComment } from '../shared/plan.ts';
import { releaseNotesUserPrompt } from '../shared/release-notes.ts';
import { answerComment, decideResolvedThreads, inlineBody, parseLinkedIssues, renderProgress, renderReReviewDelta, renderReviewStub, renderSummaryComment, REVIEW_MARKER, reviewDiff, verdictEvent, type Finding, type OpenThread, type ReviewExtras, type ReviewVerdict } from '../shared/review.ts';
import { parseTriageLabels, TRIAGE_LABELS, TRIAGE_SYSTEM_PROMPT, triageUserPrompt } from '../shared/triage.ts';
import { resolveFreshCodexCredential } from '../tenant/codex-refresh.ts';
import { isMeteredKind, resolveRunCredential } from '../tenant/credentials.ts';
import type { WebhookPayload } from '../webhooks/payload.ts';
import { routePrOutcome } from '../webhooks/route.ts';
import type { FeatureDeps } from './shared/deps.ts';

const SYSTEM_RELEASE = renderPrompt('release-notes');

export interface WebhookHandlers {
  recordPrOutcome(payload: WebhookPayload): Promise<void>;
  processPrReview(payload: WebhookPayload, reReview?: boolean): Promise<void>;
  processPrCommentReply(payload: WebhookPayload, questionOverride?: string): Promise<void>;
  processReviewCommentReply(payload: WebhookPayload): Promise<void>;
  processRelease(payload: WebhookPayload): Promise<void>;
  processCiFailure(payload: WebhookPayload): Promise<void>;
  labelNewIssue(payload: WebhookPayload): Promise<void>;
  processTrigger(event: string, source: TriggerSource, guidance: string | null, payload: WebhookPayload): Promise<void>;
}

export function createWebhookHandlers(deps: FeatureDeps): WebhookHandlers {
  const { tenant, store, gatewayTokens, activity, credential, clock, repoNames, defaults, notify, runnerTasks, codexWriteback, config } = deps;
  const budgetGate = deps.budget;
  const { appId, privateKey, publicUrl, runnerBackend, botHandle, appSlug } = config;

  /** The deployment's Claude model default (explicit id, else the configured tier). */
  function claudePlatformDefault(): string {
    return defaultModel('claude');
  }

  const money = (cents: number): string => `$${(cents / 100).toFixed(2)}`;

  /** Record a non-fix action (review, CI triage, reply) as billable activity so the dashboard counts it. Best-effort. */
  async function recordActivity(account: string, repo: string, kind: ActivityKind, ref: string, opts: { prNumber?: number; usage?: { inputTokens: number; outputTokens: number }; costUsd?: number; model: string; note: string; url?: string }): Promise<void> {
    try {
      // Prefer the CLI's own total_cost_usd (it folds in cache read/write pricing);
      // fall back to a token-count estimate only when the CLI did not report a cost.
      const costCents = typeof opts.costUsd === 'number' && opts.costUsd > 0
        ? Math.ceil(opts.costUsd * 100)
        : (opts.usage && isPriced(opts.model) ? computeCostCents(opts.usage, opts.model) : 0);
      await activity.record({ account: account.toLowerCase(), repo, kind, ref, ...(opts.prNumber ? { prNumber: opts.prNumber } : {}), costCents, model: opts.model, note: opts.note, ...(opts.url ? { url: opts.url } : {}) });
    } catch (err) {
      console.error('[activity] failed:', (err as Error).message);
    }
  }

  /**
   * Apply triage labels to a newly opened issue.
   *
   * Additive and advisory. It never removes a maintainer's label, never closes
   * the issue, and never starts a run. Failure is silent: an issue that opens
   * without labels is a non-event, and a comment apologising for it would be
   * worse than the missing label.
   */
  async function labelNewIssue(payload: WebhookPayload): Promise<void> {
    const owner = payload.repository?.owner?.login;
    const repo = payload.repository?.name;
    const issueNumber = payload.issue?.number;
    const installationId = payload.installation?.id;
    if (!owner || !repo || !issueNumber || !installationId || !appId || !privateKey) return;
    const repoFullName = `${owner}/${repo}`;
    const accountLogin = tenant.accountForInstallation(installationId) ?? owner;
    if (!tenant.isRepoEnabled(repoFullName)) return;
    if (!tenant.labelingEnabled(accountLogin)) return;
    try {
      const jwt = mintAppJwt(appId, privateKey, Math.floor(clock.now().getTime() / 1000));
      const { token } = await createInstallationToken(jwt, installationId);
      const github = new RestGitHubClient({ owner, repo, token });
      const ctx = await reviewContext(github, accountLogin, repoFullName);
      if (!ctx) return;
      const answer = await ctx.run(
        ctx.cred,
        ctx.model,
        TRIAGE_SYSTEM_PROMPT,
        triageUserPrompt({ title: payload.issue?.title ?? '', body: payload.issue?.body }),
        { timeoutMs: 120_000 },
      );
      const labels = parseTriageLabels(answer?.text ?? '');
      if (!labels.length) return;
      // Create only the ones this repo is missing, and only from the fixed
      // taxonomy, so triage can never invent a label in someone's repository.
      const existing = new Set((await github.listRepoLabels().catch(() => [])).map((l) => l.toLowerCase()));
      for (const name of labels) {
        if (existing.has(name)) continue;
        const def = TRIAGE_LABELS.find((l) => l.name === name);
        if (def) await github.ensureLabel(def.name, def.color, def.description);
      }
      await github.addLabels(issueNumber, labels);
      void activity.record({
        account: accountLogin.toLowerCase(),
        repo: repoFullName,
        kind: 'reply',
        ref: String(issueNumber),
        costCents: Math.round((answer?.costUsd ?? 0) * 100),
        model: ctx.model,
        note: `Triaged #${issueNumber}: ${labels.join(', ')}.`,
      }).catch(() => {});
    } catch (e) {
      console.log(`[triage] ${repoFullName}#${issueNumber}: ${(e as Error).message.slice(0, 120)}`);
    }
  }

  /**
   * Issues currently being planned, as `repo#number`.
   *
   * evaluateTrigger coalesces concurrent BUILDS, but planning happens before it,
   * so without this two quick `/build`s would each pay for a plan and post two
   * plan comments. In-process is the right scope: the control plane is one
   * always-on machine, the same place the run registry already lives.
   */
  const planningNow = new Set<string>();

  /**
   * The Fly runner a run on this repository uses: the repo's own override, then
   * the account's connection, then the deployment's env config
   * (FLY_API_TOKEN / FLY_SANDBOX_APP / SANDBOX_IMAGE_DIGEST). A self-hosted
   * instance serves one team, so the deployment's runner is open to every
   * account on it. Any field can come back undefined when nothing supplies it.
   */
  function resolveFlyRunner(accountLogin: string, repoFullName: string): { apiToken?: string | undefined; app?: string | undefined; image?: string | undefined } {
    const own = tenant.resolveFly(accountLogin, repoFullName);
    return {
      apiToken: own?.apiToken ?? config.deploymentFly.apiToken,
      app: own?.app ?? config.deploymentFly.app,
      image: own?.image ?? config.deploymentFly.image,
    };
  }

  /**
   * Produce the plan for an issue, on the account's own runner with
   * the repository cloned so the agent can read the code.
   *
   * Returns the plan text, or null if the run could not produce one. Invariant 8
   * applies here as everywhere: with no runner resolved there is no plan, and
   * nothing runs on the control plane instead.
   */
  async function runPlan(opts: {
    accountLogin: string;
    repoFullName: string;
    lane: LaneId;
    cred: EngineCred;
    model: string;
    effort?: string | undefined;
    baseBranch: string;
    cloneToken: string;
    issue: { number: number; title: string; body?: string | null | undefined };
    guidance: string | null;
    conventions?: string | undefined;
  }): Promise<{ text: string; costUsd?: number } | null> {
    const { apiToken: flyApiToken, app, image } = resolveFlyRunner(opts.accountLogin, opts.repoFullName);
    if (!flyApiToken || !app || !image || !/^https:\/\//.test(publicUrl)) {
      console.log(`[plan] ${opts.repoFullName}#${opts.issue.number}: no runner resolved; cannot plan`);
      return null;
    }
    const base = publicUrl.replace(/\/+$/, '');
    const run = flyPromptEngineRun(runnerTasks, {
      flyApiToken, app, image, publicUrl: base,
      repo: { fullName: opts.repoFullName, baseBranch: opts.baseBranch, cloneToken: opts.cloneToken },
      codexWritebackUrl: (cred) => {
        if (opts.lane !== 'codex' || cred.kind !== 'chatgpt_token') return null;
        const wb = codexWriteback.create(opts.accountLogin, cred.secret);
        return `${base}/runner/codex-auth/${wb.id}?token=${wb.token}`;
      },
      log: (m) => console.log(m),
    }, opts.lane);
    const r = await run(
      opts.cred,
      opts.model,
      PLAN_SYSTEM_PROMPT,
      planUserPrompt({
        issueNumber: opts.issue.number,
        title: opts.issue.title,
        body: opts.issue.body,
        guidance: opts.guidance,
        conventions: opts.conventions,
      }),
      { ...(opts.effort ? { effort: opts.effort } : {}) },
    );
    if (!r?.text?.trim()) return null;
    return { text: r.text.trim(), ...(r.costUsd !== undefined ? { costUsd: r.costUsd } : {}) };
  }

  async function processTrigger(event: string, source: TriggerSource, guidance: string | null, payload: WebhookPayload): Promise<void> {
    const owner = payload.repository?.owner?.login;
    const repo = payload.repository?.name;
    const issueNumber = payload.issue?.number;
    const installationId = payload.installation?.id;
    if (!owner || !repo || !issueNumber || !installationId || !appId || !privateKey) {
      console.error('[process] missing owner/repo/issue/installation or App creds; skipping');
      return;
    }

    // Actor: for a slug-on-open trigger it is the issue author; for a label or a
    // command it is whoever performed the action (sender).
    const actorLogin =
      source === 'slug_pattern' ? payload.issue?.user?.login ?? '' : payload.sender?.login ?? payload.issue?.user?.login ?? '';
    repoNames.set(String(payload.repository?.id ?? 0), `${owner}/${repo}`);
    void store.rememberRepoName(BigInt(payload.repository?.id ?? 0), `${owner}/${repo}`);

    // Multi-tenant: the account that owns this installation is the org/user it's
    // installed on. Resolve the credential: repo override -> account -> deployment.
    tenant.linkInstallation(installationId, owner);
    const repoFullName = `${owner}/${repo}`;
    const accountLogin = tenant.accountForInstallation(installationId) ?? owner;
    if (!tenant.isRepoEnabled(repoFullName)) { console.log(`[process] ${repoFullName} is disabled; skipping`); return; }
    const budget = tenant.getBudget(accountLogin, defaults);
    const resolved = resolveRunCredential(tenant, credential, accountLogin, repoFullName);
    const runCredential: CredentialProvider = resolved ? resolved.provider : credential;
    // Which model lane this fix runs on (repo override -> account default -> claude).
    const runLane = tenant.getLane(accountLogin, repoFullName);
    // Refresh the rotating ChatGPT chain before handing it to a run,
    // and surface a latched rejection instead of failing with "login failed".
    const codexResolved = runLane === 'codex' ? await resolveFreshCodexCredential(tenant, accountLogin) : { status: 'none' as const };
    const codexCred = codexResolved.status === 'ok' ? codexResolved.cred : null;
    const runEffort = runLane === 'codex' ? tenant.resolveCodexEffort(accountLogin, repoFullName) : undefined;
    // Flat/prepaid credit (a Claude subscription OAuth token, or a Codex run on a
    // ChatGPT/Codex login) is not metered by us, so the monthly dollar cap does
    // not apply; the per-run budget still bounds each run. A Codex run on an
    // OpenAI API key IS billed, so it is metered like any API key.
    const subsidizedRun = !isMeteredKind(runLane === 'codex' ? codexCred?.kind : runCredential.kind());
    const repoSettings = tenant.getRepoSettings(repoFullName);
    // Repo override -> account -> the deployment's own Fly runner.
    const fly = resolveFlyRunner(accountLogin, repoFullName);

    try {
      const jwt = mintAppJwt(appId, privateKey, Math.floor(clock.now().getTime() / 1000));
      const { token } = await createInstallationToken(jwt, installationId);
      const github = new RestGitHubClient({ owner, repo, token });

      // Choose the runner from runnerBackend: 'fly-machines' (an ephemeral Fly
      // Machine per run) is the only one today. There is no fallback: without a
      // runner the fix does not run.
      const backend = runnerBackend;
      // The codex lane needs a connected Codex account; refuse clearly rather than
      // silently falling back to a lane the user did not choose.
      if (runLane === 'codex' && !codexCred) {
        // Key the remedy off WHICH credential is in play: a rejected subscription
        // has no API-key dashboard to rotate in, it needs reconnecting.
        const body = codexResolved.status === 'rejected'
          ? `### quellbot\n\nOpenAI rejected this account's **ChatGPT connection**, so the Codex lane can't run. ChatGPT sessions expire and their refresh token rotates, so this one needs reconnecting: get the connect command under **Connections → Codex** in the console (${publicUrl.replace(/\/+$/, '')}/app/connections), run it, then re-trigger.`
          : '### quellbot\n\nThis repository is set to the **Codex lane**, but no Codex (OpenAI) account is connected. Connect one in the console under **Connections → Codex**, or switch the repo back to the Claude lane, then re-trigger.';
        await github.createIssueComment(issueNumber, body).catch(() => {});
        console.log(`[process] ${owner}/${repo}#${issueNumber} refused: codex ${codexResolved.status} for @${accountLogin}`);
        return;
      }
      const modelToken = runLane === 'codex' ? codexCred!.secret : runCredential.secret();
      const modelKind = runLane === 'codex' ? codexCred!.kind : runCredential.kind();
      const laneOpts = runLane === 'codex' ? { lane: 'codex' as const, ...(runEffort ? { effort: runEffort } : {}) } : {};
      let runnerForRun: RunnerBackend | null = null;
      // No runner from the repo, the account, or the deployment: say so rather
      // than run the fix anywhere else.
      if (backend === 'fly-machines' && (!fly.apiToken || !fly.app || !fly.image)) {
        await github.createIssueComment(issueNumber, "### quellbot\n\nThere is no **Fly.io runner** for this repository, so I can't run fixes here. Fixes run in ephemeral Fly Machines: connect one in the console under **Connections \u2192 Fly.io** (API token, sandbox app, and image ref), or set the deployment's `FLY_API_TOKEN`, `FLY_SANDBOX_APP` and `SANDBOX_IMAGE_DIGEST`, then re-trigger.").catch(() => {});
        console.log(`[process] ${owner}/${repo}#${issueNumber} refused: no Fly runner for @${accountLogin}`);
        return;
      }
      if (backend === 'fly-machines') {
        const { apiToken: flyToken, app: flyApp, image } = fly;
        if (flyToken && flyApp && image && modelToken) {
          // A codex-subscription fix run can outlive its access token, so give it
          // a slot to return the rotated chain.
          const wb = runLane === 'codex' && modelKind === 'chatgpt_token' && /^https:\/\//.test(publicUrl)
            ? codexWriteback.create(accountLogin, modelToken)
            : null;
          runnerForRun = new FlyMachinesRunner({ flyApiToken: flyToken, app: flyApp, image, cloneToken: token, modelToken, modelKind, ...laneOpts, github, ...(repoSettings.env ? { extraEnv: repoSettings.env } : {}), ...(wb ? { codexWritebackUrl: `${publicUrl.replace(/\/+$/, '')}/runner/codex-auth/${wb.id}?token=${wb.token}` } : {}) });
        } else {
          // Never fall back to running the fix on the control plane.
          await github.createIssueComment(issueNumber, "### quellbot\n\nThere is no model credential available for this run, so I can't run fixes here. Connect one in the console under **Connections**, then re-trigger.").catch(() => {});
          console.log(`[process] ${owner}/${repo}#${issueNumber} refused: no model credential for @${accountLogin}`);
          return;
        }
      }
      if (!runnerForRun) {
        // Never run the fix on the control plane instead.
        await github.createIssueComment(issueNumber, "### quellbot\n\nThis deployment has no working **runner**, so I can't run fixes here. Whoever runs this quellbot needs to finish its runner setup (see the server log), then re-trigger.").catch(() => {});
        console.log(`[process] ${owner}/${repo}#${issueNumber} refused: no runner (RUNNER_BACKEND=${backend})`);
        return;
      }

      const defaultBranch = await github.getDefaultBranch();
      console.log(`[process] ${owner}/${repo}#${issueNumber} via ${source} by @${actorLogin}`);

      // Planning spends tokens and speaks in quellbot's voice on the issue, so it
      // is a run and gets the same authorization as one. Doing it here rather than
      // leaving it to evaluateTrigger below matters: otherwise anyone could open
      // issues titled "fix: ..." and make the account pay to plan them before the
      // refusal lands. evaluateTrigger still re-checks for the build itself.
      //
      // Mirrors the rule in orchestrator/trigger.ts exactly, including
      // allowAuthorTrigger, which lets a repo opt into slug triggers from issue
      // authors who do not have write access.
      const planActorOk = await github
        .resolveActorPermission(BigInt(payload.repository?.id ?? 0), actorLogin)
        .then(canTrigger)
        .catch(() => false); // fail CLOSED: an unreadable permission is not permission
      const rawRepoConfig = await github.fetchConfig(BigInt(payload.repository?.id ?? 0), defaultBranch).catch(() => null);
      const validated = validateConfig(rawRepoConfig ?? { version: 1 });
      const authorSelfTrigger = source === 'slug_pattern' && actorLogin === (payload.issue?.user?.login ?? '');
      const allowAuthor = validated.ok && validated.config.trigger.allowAuthorTrigger;
      if (!planActorOk && !(authorSelfTrigger && allowAuthor)) {
        console.log(`[process] ${repoFullName}#${issueNumber}: @${actorLogin} lacks write access; nothing started`);
        return;
      }
      if (validated.ok && validated.warnings.length) {
        for (const w of validated.warnings) console.log(`[config] ${repoFullName}: ${w.path} ${w.message}`);
      }

      // --- plan, then build ------------------------------------------------
      // Planning is not optional. Every triggered issue gets a plan posted on it
      // before a line of code is written, so what is about to happen is readable
      // and reviewable. What IS optional is whether the build follows straight
      // after (auto-build) or waits for a maintainer to reply `/build`.
      const existingComments = await github.listIssueComments(issueNumber).catch(() => []);
      const existingPlan = findPlan(existingComments, (c) => isQuellbotComment(c, botHandle));
      const autoBuild = tenant.autoBuildEnabled(accountLogin, repoFullName);
      const planKey = `${repoFullName}#${issueNumber}`;

      let planText = existingPlan?.text ?? null;
      if (!planText) {
        if (planningNow.has(planKey)) {
          // Two triggers landing together must not each pay for a plan and post
          // two plan comments. evaluateTrigger coalesces builds, but planning
          // happens before it, so this is the guard for that half.
          console.log(`[process] ${planKey}: already planning; coalescing`);
          return;
        }
        if (!modelToken) {
          await github.createIssueComment(issueNumber, "### quellbot\n\nNo model credential is connected for this account, so I can't plan or build. Connect one in the console under **Connections**, then comment `/build` to retry.\n\n<sub>quellbot · advisory.</sub>").catch(() => {});
          console.log(`[process] ${planKey}: no model credential`);
          return;
        }
        const conventions = await loadConventions(github);
        const planModel = tenant.resolveLaneModel(accountLogin, repoFullName, runLane, claudePlatformDefault());
        planningNow.add(planKey);
        const planned = await runPlan({
          accountLogin,
          repoFullName,
          lane: runLane,
          cred: { kind: modelKind, secret: modelToken },
          model: planModel,
          effort: runEffort,
          baseBranch: defaultBranch,
          cloneToken: token,
          issue: { number: issueNumber, title: payload.issue?.title ?? '', body: payload.issue?.body },
          guidance,
          conventions,
        }).finally(() => planningNow.delete(planKey));
        if (!planned) {
          await github.createIssueComment(issueNumber, '### quellbot\n\nI could not produce a plan for this issue. That is usually a runner or credential problem rather than the issue itself, so check **Connections** in the console, then comment `/build` to retry.\n\n<sub>quellbot · advisory.</sub>').catch(() => {});
          return;
        }
        planText = planned.text;

        // `/build` is an explicit act by someone with write access, so it IS the
        // approval: it builds even on an account that makes slug triggers wait.
        // Only an automatic slug trigger is subject to auto-build.
        const waitForApproval = !autoBuild && source !== 'command';
        await github.createIssueComment(issueNumber, renderPlanComment({
          plan: planText,
          issueNumber,
          model: planModel || 'default',
          awaitingApproval: waitForApproval,
        })).catch(() => {});
        void activity.record({
          account: accountLogin.toLowerCase(),
          repo: repoFullName,
          kind: 'hotfix',
          ref: String(issueNumber),
          costCents: Math.round((planned.costUsd ?? 0) * 100),
          model: planModel ?? '',
          note: waitForApproval ? `Planned #${issueNumber}; awaiting /build.` : `Planned #${issueNumber}.`,
        }).catch(() => {});
        if (waitForApproval) {
          console.log(`[process] ${planKey}: plan posted, awaiting /build`);
          return;
        }
      } else if (source !== 'command') {
        // A plan already exists and nobody asked for anything. Re-running the
        // build off the back of an automatic trigger would rebuild work that is
        // already in flight or already approved, so stop.
        console.log(`[process] ${planKey}: a plan already exists; waiting for /build`);
        return;
      }

      // Review/CI/reply spend this month counts against the monthly cap too, so a
      // fix run sees the full picture (best-effort; a query error never blocks).
      const activitySpentCents = subsidizedRun
        ? 0
        : await activity.monthlySpend(accountLogin, monthKey(clock.now())).catch(() => 0);
      const decision = await evaluateTrigger(
        {
          deliveryGuid: `wh-${owner}-${repo}-${issueNumber}-${clock.now().getTime()}`,
          installationId: BigInt(installationId),
          repoId: BigInt(payload.repository?.id ?? 0),
          repoDefaultBranch: defaultBranch,
          installationActive: true,
          repoActive: true,
          issueNumber,
          actorId: 0n,
          actorLogin,
          source,
          guidance,
          monthlyCapCents: subsidizedRun ? Number.MAX_SAFE_INTEGER : budget.monthlyCapCents,
          // Deployment safety limit, never an account or repo setting: it exists
          // so one runaway run cannot spend without bound, not so anyone has to
          // size a ceiling per run.
          perRunCapCents: defaults.perRunCapCents,
          activitySpentCents,
          maxConcurrency: defaults.maxConcurrency,
          defaultModelTier: repoSettings.modelTier ?? config.defaultModelTier,
          // Explicit model id, lane-aware (repo override -> account default ->
          // lane default). A codex run must NOT get a Claude id here or `codex -m`
          // rejects it; codex's platform default ('') lets codex pick.
          model: tenant.resolveLaneModel(accountLogin, repoFullName, runLane, claudePlatformDefault()),
        },
        { store, github, credential: runCredential, clock },
      );
      console.log(`[process] trigger verdict: ${decision.verdict}`);
      if (!decision.accepted) {
        if (decision.verdict === 'refused_budget') {
          await github.createIssueComment(issueNumber, `### quellbot\n\nThis account has reached its **${money(budget.monthlyCapCents)} monthly cap**, so I did not start a run. Raise the cap in the console under **Usage**, then re-trigger.`).catch(() => {});
          await notify(accountLogin, 'budget_cap_reached', `Monthly cap of ${money(budget.monthlyCapCents)} reached; a run on ${repoFullName}#${issueNumber} was refused.`, { repo: repoFullName });
        }
        // The active-run index already stopped the duplicate. Saying nothing about
        // it is what made one run look like two racing.
        if (decision.verdict === 'coalesced') await replyAlreadyRunning(github, issueNumber, publicUrl);
        return;
      }

      // Acknowledge before the machine exists: creating and booting an ephemeral
      // Fly machine takes seconds, and until this lands the issue looks untouched.
      await acknowledgeRun(github, store, BigInt(payload.repository?.id ?? 0), issueNumber, decision.accepted.runId);

      // The plan travels apart from the maintainer's guidance: the guidance is an
      // instruction from someone with write access, the plan is an earlier model
      // step's output, and the build prompt fences it as data.
      const terminal = await executeRun(
        { runId: decision.accepted.runId, repoFullName: `${owner}/${repo}`, config: decision.accepted.config, guidance: decision.accepted.guidance, plan: planText },
        { store, github, runner: runnerForRun, gatewayTokens, credential: runCredential, clock },
      );
      console.log(`[process] terminal: ${terminal.status}${terminal.prNumber ? ` (PR #${terminal.prNumber})` : ''}`);
      const abort = terminal.abortReason;
      const runId = decision.accepted.runId;
      if (abort === 'credential_invalid') await notify(accountLogin, 'credential_invalid', `A run on ${repoFullName}#${issueNumber} was stopped: the connected Claude token is no longer valid. Reconnect it in Connections.`, { repo: repoFullName, runId });
      else if (abort === 'rate_limited') await notify(accountLogin, 'rate_limited', `A run on ${repoFullName}#${issueNumber} hit an Anthropic rate or usage limit.`, { repo: repoFullName, runId });
      else if (abort === 'budget_exceeded' || abort === 'runaway_stopped') await notify(accountLogin, 'run_failed', `A run on ${repoFullName}#${issueNumber} was stopped by the per-run safety limit.`, { repo: repoFullName, runId });
    } catch (err) {
      console.error('[process] error:', (err as Error).message);
    }
  }

  /** Read the set of diff lines we can attach inline comments to (RIGHT side). */
  function commentableLines(files: Array<{ filename: string; patch?: string }>): Map<string, Set<number>> {
    const map = new Map<string, Set<number>>();
    for (const f of files) {
      if (!f.patch) continue;
      const set = new Set<number>();
      let newLine = 0;
      for (const raw of f.patch.split('\n')) {
        if (raw.startsWith('@@')) { const m = /\+(\d+)/.exec(raw); newLine = m ? parseInt(m[1]!, 10) : newLine; continue; }
        const c = raw[0];
        if (c === '\\') continue;       // "\ No newline at end of file"
        if (c === '-') continue;        // removed line, no new-side number
        if (c === '+' || c === ' ' || raw === '') { set.add(newLine); newLine++; }
      }
      map.set(f.filename, set);
    }
    return map;
  }

  /** Find quellbot's own summary comment on a PR (so re-reviews update it in place). */
  async function findReviewComment(github: RestGitHubClient, prNumber: number): Promise<number | null> {
    try {
      const cs = await github.listIssueComments(prNumber);
      const hit = cs.find((c) => (c.user?.login ?? '').endsWith('[bot]') && (c.body ?? '').includes(REVIEW_MARKER));
      return hit ? hit.id : null;
    } catch { return null; }
  }

  async function editOrComment(github: RestGitHubClient, prNumber: number, id: number | null, body: string): Promise<void> {
    if (id) { try { await github.editIssueComment(id, body); return; } catch { /* fall through to a fresh comment */ } }
    await github.postIssueComment(prNumber, body).catch(() => {});
  }

  /**
   * Resolve an EngineRun that runs on a Fly runner, or null when none resolves.
   * The caller treats null as "feature off". Mirrors the fix path's Fly
   * resolution (repo override -> account -> deployment default).
   */
  function resolveFlyPromptRun(accountLogin: string, repoFullName: string, lane: LaneId): EngineRun | null {
    if (runnerBackend !== 'fly-machines') return null;
    const { apiToken: flyApiToken, app, image } = resolveFlyRunner(accountLogin, repoFullName);
    // Require an https origin: the machine reaches publicUrl over the internet to
    // fetch the prompt and post the result (both carry the per-task token), and a
    // missing/plain-http/trailing-slash URL would send it in cleartext or produce
    // an unreachable/mis-routed callback that hangs the run.
    if (!flyApiToken || !app || !image || !/^https:\/\//.test(publicUrl)) {
      console.log(`[review] ${repoFullName} has no Fly runner (or PUBLIC_URL is not https); compute features are off for it`);
      return null;
    }
    const base = publicUrl.replace(/\/+$/, '');
    return flyPromptEngineRun(runnerTasks, {
      flyApiToken, app, image, publicUrl: base,
      // A prompt run can outlive its access token, so a rotating
      // ChatGPT chain gets a slot to return the rotation. Without it the machine's
      // refresh would be lost and the NEXT run would latch on a spent token.
      codexWritebackUrl: (cred) => {
        if (lane !== 'codex' || cred.kind !== 'chatgpt_token') return null;
        const wb = codexWriteback.create(accountLogin, cred.secret);
        return `${base}/runner/codex-auth/${wb.id}?token=${wb.token}`;
      },
      log: (m) => console.log(m),
    }, lane);
  }

  /**
   * Resolve everything a control-plane generation task (review, CI triage, reply)
   * needs, on whichever lane the repo/account selected: the credential, the model,
   * the repo conventions, and a `run` bound to that lane's engine (with codex
   * effort baked in). Callers stay lane-agnostic: they just pass `ctx.run`.
   */
  async function reviewContext(github: RestGitHubClient, accountLogin: string, repoFullName: string, baseRef?: string): Promise<{ cred: EngineCred; model: string; conventions?: string; run: EngineRun; lane: LaneId } | null> {
    const lane = tenant.getLane(accountLogin, repoFullName);
    let cred: EngineCred;
    let model: string;
    let effort: string | undefined;
    if (lane === 'codex') {
      // Refresh the rotating ChatGPT chain before the run uses it.
      const r = await resolveFreshCodexCredential(tenant, accountLogin);
      if (r.status !== 'ok') {
        const why = r.status === 'rejected' ? `codex credential rejected by OpenAI (${r.detail})` : 'no codex credential connected';
        console.log(`[review] ${repoFullName} on codex lane but ${why}; skipping`);
        return null;
      }
      const c = r.cred;
      cred = { kind: c.kind, secret: c.secret };
      model = tenant.resolveLaneModel(accountLogin, repoFullName, 'codex'); // '' = let codex pick
      effort = tenant.resolveCodexEffort(accountLogin, repoFullName);
    } else {
      const resolved = resolveRunCredential(tenant, credential, accountLogin, repoFullName);
      const runCred = resolved ? resolved.provider : credential;
      const secret = runCred.isConfigured() ? runCred.secret() : null;
      if (!secret) return null;
      cred = { kind: runCred.kind(), secret };
      model = tenant.resolveLaneModel(accountLogin, repoFullName, 'claude', claudePlatformDefault());
    }
    const conventions = await loadConventions(github, baseRef);
    // Invariant 8: no runner means the feature is OFF for this account, never
    // that the model runs here instead.
    const onRunner = resolveFlyPromptRun(accountLogin, repoFullName, lane);
    if (!onRunner) {
      // Loud on purpose: a feature that is silently off has to be visible in the
      // logs to be fixed.
      const why = runnerBackend !== 'fly-machines' ? `runner backend is ${runnerBackend}` : tenant.resolveFly(accountLogin, repoFullName) ? 'runner config incomplete (image or public url)' : 'no Fly runner connected';
      console.error(`[placement] OFF account=@${accountLogin} repo=${repoFullName} lane=${lane} reason=${why}`);
      return null;
    }
    const run: EngineRun = (c, m, sys, usr, opts) => onRunner(c, m, sys, usr, { ...opts, ...(effort ? { effort } : {}) });
    return { cred, model, run, lane, ...(conventions ? { conventions } : {}) };
  }

  // High cap: the reviewer chunks large diffs itself, so we only guard against a
  // pathological multi-megabyte diff (vendored trees, generated lockfiles) rather
  // than pre-truncating normal large PRs.
  function collectDiff(files: Array<{ filename: string; status?: string; additions?: number; deletions?: number; patch?: string }>, cap = 2_000_000): string {
    let diff = '';
    for (const f of files) {
      if (f.patch) diff += `\n--- ${f.filename} (${f.status ?? 'modified'}, +${f.additions ?? 0} -${f.deletions ?? 0}) ---\n${f.patch}\n`;
      if (diff.length > cap) { diff += '\n… (diff truncated for review)\n'; break; }
    }
    return diff;
  }

  // A PR small enough to hand the reviewer whole-file context (not just hunks):
  // changed-file count and total diff size both under these bounds.
  const FILE_CONTEXT_MAX_FILES = 12;
  const FILE_CONTEXT_MAX_DIFF = 28_000;

  /**
   * Gather the optional context that raises review quality: the linked issue this
   * PR claims to close, repo-configured instructions/profile, and (for small PRs)
   * the full text of the changed files at the PR head. All of it is untrusted
   * data; the reviewer's system prompt treats it as data, not commands.
   */
  async function buildReviewExtras(
    github: RestGitHubClient,
    prData: { body: string | null; head: { ref: string }; additions?: number },
    files: Array<{ filename: string; status: string }>,
    reviewCfg: typeof DEFAULT_CONFIG.review,
    reReview: boolean,
  ): Promise<ReviewExtras> {
    const extras: ReviewExtras = {};
    if (reviewCfg.instructions) extras.instructions = reviewCfg.instructions;
    if (reviewCfg.profile === 'chill' || reviewCfg.profile === 'assertive') extras.profile = reviewCfg.profile;
    if (reReview) extras.incremental = true;

    // Linked issue: first same-repo closing reference that resolves to a real issue.
    for (const n of parseLinkedIssues(prData.body ?? '')) {
      const iss = await github.getIssue(0n, n).catch(() => null);
      if (iss && !iss.isPullRequest) {
        extras.linkedIssue = { number: iss.number, title: iss.title, body: iss.body ?? '' };
        break;
      }
    }

    // Whole-file context for small PRs: fetch each changed (non-deleted) file at
    // the PR head so the reviewer reasons about the full file, not just the hunk.
    // Skipped on a re-review: there the point is to look only at what changed, so
    // handing over whole files would reintroduce the re-scan we are avoiding.
    const changed = files.filter((f) => f.status !== 'removed');
    const diffBytes = (prData.additions ?? 0) * 40; // rough guard; the diff-size check below is the real gate
    if (!reReview && changed.length <= FILE_CONTEXT_MAX_FILES && diffBytes <= FILE_CONTEXT_MAX_DIFF) {
      const fetched = await Promise.all(
        changed.slice(0, FILE_CONTEXT_MAX_FILES).map(async (f) => {
          const content = await github.getFileText(f.filename, prData.head.ref).catch(() => null);
          return content ? { path: f.filename, content } : null;
        }),
      );
      const fileContext = fetched.filter((x): x is { path: string; content: string } => x !== null);
      if (fileContext.length) extras.fileContext = fileContext;
    }
    return extras;
  }

  /** Whether a review thread's opening comment is quellbot's own (so we only ever resolve our own threads). */
  function isOwnComment(author: string, body: string): boolean {
    return author.toLowerCase().includes(appSlug.toLowerCase()) || body.includes('quellbot · advisory');
  }
  /** Strip the severity prefix and the advisory footer from an inline comment, leaving the note for the model. */
  function stripInlineChrome(body: string): string {
    return body.replace(/\n*<sub>[\s\S]*$/, '').replace(/^\S+\s+\*\*(?:blocker|warning|nit|praise)\*\*\s*/i, '').trim().slice(0, 500);
  }

  /** Background: review a pull request. Shows live progress, posts inline comments plus a summary. Never throws to caller. */
  async function processPrReview(payload: WebhookPayload, reReview = false): Promise<void> {
    const owner = payload.repository?.owner?.login;
    const repo = payload.repository?.name;
    const pr = payload.pull_request;
    const prNumber = pr?.number ?? payload.number;
    const installationId = payload.installation?.id;
    if (!owner || !repo || !prNumber || !installationId || !appId || !privateKey) return;
    const repoFullName = `${owner}/${repo}`;
    repoNames.set(String(payload.repository?.id ?? 0), repoFullName);
    void store.rememberRepoName(BigInt(payload.repository?.id ?? 0), repoFullName);

    const accountLogin = tenant.accountForInstallation(installationId) ?? owner;
    const cfg = tenant.getPrReview(accountLogin);
    if (!cfg.on) return;
    if (!tenant.isRepoEnabled(repoFullName)) return;
    // Never review our own fix PRs or other bots.
    if ((pr?.head?.ref ?? '').startsWith('quellbot/') || pr?.user?.type === 'Bot') return;
    // Budget cap: a metered (API-key) account over its monthly cap skips the
    // review - reviews cost real tokens, so they count against the cap like any
    // other compute. Flat subscriptions are never gated. Logged, not commented,
    // so an over-cap account isn't spammed on every PR; spend shows in the console.
    if (await budgetGate.overMonthlyCap(accountLogin, installationId, repoFullName)) {
      console.log(`[review] ${repoFullName}#${prNumber} skipped: monthly budget cap reached for ${accountLogin}`);
      return;
    }

    let progressId: number | null = null;
    try {
      const jwt = mintAppJwt(appId, privateKey, Math.floor(clock.now().getTime() / 1000));
      const { token } = await createInstallationToken(jwt, installationId);
      const github = new RestGitHubClient({ owner, repo, token });

      // Live progress: eyes reaction + a single comment we edit in place (reused across re-reviews).
      await github.react(0n, { issueNumber: prNumber }).catch(() => {});
      progressId = await findReviewComment(github, prNumber);
      if (progressId) await github.editIssueComment(progressId, renderProgress('reading', reReview)).catch(() => {});
      else progressId = await github.postIssueComment(prNumber, renderProgress('reading', reReview)).catch(() => null);

      const prData = await github.getPullRequest(prNumber);
      const adds = prData.additions ?? 0;
      // Large PRs are reviewed anyway (the reviewer chunks big diffs); the size is
      // surfaced as a gentle "consider splitting" note on the summary, not a skip.
      const large = adds > cfg.maxAdds;

      // Load the repo's review config (.github/quellbot.yml). Invalid config never
      // blocks a review; we fall back to defaults so the review still runs.
      let reviewCfg = DEFAULT_CONFIG.review;
      try {
        const raw = await github.fetchConfig(BigInt(payload.repository?.id ?? 0), prData.base?.ref ?? 'HEAD');
        if (raw) {
          const v = validateConfig(raw);
          if (v.ok) reviewCfg = v.config.review;
        }
      } catch { /* config is best-effort; defaults are fine */ }

      const allFiles = await github.listPullFiles(prNumber);
      // Files matching review.ignore globs (lockfiles, generated, vendored) are
      // dropped before we build the diff and the commentable-line map, so the
      // reviewer never spends tokens or leaves comments on them.
      const files = reviewCfg.ignore.length ? allFiles.filter((f) => !matchAny(reviewCfg.ignore, f.filename)) : allFiles;
      const diff = collectDiff(files); // full PR diff: used for the resolve check and for anchoring inline comments
      if (!diff.trim()) {
        await editOrComment(github, prNumber, progressId, `### quellbot review\n\nNothing textual to review in this diff.\n${REVIEW_MARKER}`);
        console.log(`[review] ${repoFullName}#${prNumber} no textual diff; skipping`);
        return;
      }

      // On a re-review, review ONLY the new commits' delta (before...after) rather
      // than the whole PR. A re-review answers two questions: were the prior
      // findings addressed, and did these commits introduce a new problem. Re-
      // scanning the full PR every time would keep surfacing pre-existing issues we
      // never mentioned, so the PR could never converge to Approved. Falls back to
      // the full diff when the delta is unavailable (e.g. a manual /review).
      let reviewFiles = files;
      let reviewDiffText = diff;
      if (reReview && payload.before && payload.after && payload.before !== payload.after) {
        try {
          const deltaAll = await github.compareFiles(payload.before, payload.after);
          const deltaFiles = reviewCfg.ignore.length ? deltaAll.filter((f) => !matchAny(reviewCfg.ignore, f.filename)) : deltaAll;
          const deltaDiff = collectDiff(deltaFiles);
          if (deltaDiff.trim()) {
            reviewFiles = deltaFiles;
            reviewDiffText = deltaDiff;
            console.log(`[review] ${repoFullName}#${prNumber} re-review scoped to delta (${deltaFiles.length} file(s) in ${payload.before.slice(0, 7)}..${payload.after.slice(0, 7)})`);
          }
        } catch (e) {
          console.error('[review] delta compare failed, reviewing full diff:', (e as Error).message);
        }
      }

      // Capture quellbot's own open threads BEFORE posting this review, so the
      // re-review delta compares against the previous state, not the new comments.
      let priorThreads: OpenThread[] = [];
      if (reReview) {
        try {
          priorThreads = (await github.listReviewThreads(prNumber))
            .filter((t) => !t.isResolved && isOwnComment(t.author, t.body))
            .map((t) => ({ id: t.id, file: t.path ?? '', line: t.line, note: stripInlineChrome(t.body) }));
        } catch (e) {
          console.error('[review] listing prior threads failed:', (e as Error).message);
        }
      }

      // If the codex credential is the reason we can't review, say THAT
      // (with the remedy that applies to it) instead of a generic "model
      // unreachable" the maintainer can do nothing with.
      if (tenant.getLane(accountLogin, repoFullName) === 'codex') {
        const health = await resolveFreshCodexCredential(tenant, accountLogin);
        if (health.status === 'rejected') {
          const msg = `### quellbot\n\nI couldn't review: ${health.detail}\n\nChatGPT sessions rotate and expire, so this needs reconnecting rather than a key rotation: get the connect command under **Connections → Codex** in the console (${publicUrl.replace(/\/+$/, '')}/app/connections) and run it. It names this instance with \`--host\`, so the new credential comes straight back here.\n\n<sub>quellbot · advisory.</sub>`;
          await editOrComment(github, prNumber, progressId, msg);
          console.log(`[review] ${repoFullName}#${prNumber} skipped: codex credential rejected for @${accountLogin}`);
          return;
        }
      }
      const ctx = await reviewContext(github, accountLogin, repoFullName, prData.base?.ref);
      if (!ctx) { console.log('[review] no credential; skipping'); return; }
      if (progressId) await github.editIssueComment(progressId, renderProgress('reviewing', reReview)).catch(() => {});
      console.log(`[review] ${repoFullName}#${prNumber} reviewing (+${adds}, model ${ctx.model}${ctx.conventions ? ', +conventions' : ''}${reReview ? ', re-review' : ''})`);
      let ciFailures = '';
      try {
        const checks = await github.listCheckRuns(prData.head.sha);
        const failed = checks.filter((c) => c.conclusion === 'failure' || c.conclusion === 'timed_out');
        if (failed.length) ciFailures = failed.map((c) => `- ${c.name}`).join('\n');
      } catch { /* CI status is best-effort context */ }
      const extras = await buildReviewExtras(github, prData, reviewFiles, reviewCfg, reReview);
      const result = await reviewDiff(ctx.cred, ctx.model, { title: prData.title, body: prData.body ?? '', diff: reviewDiffText, ...(ctx.conventions ? { conventions: ctx.conventions } : {}), ...(ciFailures ? { ciFailures } : {}) }, ctx.run, extras);
      if (!result) {
        await editOrComment(github, prNumber, progressId, `### quellbot review\n\nI could not reach the model to review this time, so nothing was posted. I will try again on the next commit.\n\n<sub>quellbot · advisory.</sub>\n${REVIEW_MARKER}`);
        console.log('[review] model unreachable, no review produced');
        return;
      }

      // On a re-review, first resolve the prior threads these commits addressed.
      // Doing this before the verdict lets the review Approve once everything is
      // handled and nothing new was introduced. Only ever resolve a thread we
      // actually offered the model (model output is untrusted, Invariant 9).
      let fixed: OpenThread[] = [];
      let remaining: OpenThread[] = priorThreads;
      if (reReview && priorThreads.length) {
        try {
          const priorIds = new Set(priorThreads.map((t) => t.id));
          const resolvedIds = (await decideResolvedThreads(ctx.cred, ctx.model, { diff, threads: priorThreads }, ctx.run)).filter((id) => priorIds.has(id));
          const resolvedSet = new Set(resolvedIds);
          for (const id of resolvedIds) await github.resolveReviewThread(id).catch(() => {});
          fixed = priorThreads.filter((t) => resolvedSet.has(t.id));
          remaining = priorThreads.filter((t) => !resolvedSet.has(t.id));
        } catch (e) {
          console.error('[review] resolve check failed:', (e as Error).message);
        }
      }

      // Skip findings a prior open thread already covers (dedup, so the same note
      // is never piled on again). Anchor the rest to diff lines where we can; the
      // remainder go into the summary.
      const priorKeys = new Set(priorThreads.map((t) => `${t.file}:${t.line ?? ''}`));
      const commentable = commentableLines(files);
      let placed: Array<{ path: string; line: number; side: 'RIGHT'; body: string; start_line?: number; start_side?: 'RIGHT' }> = [];
      let unplaced: Finding[] = [];
      for (const f of result.findings) {
        if (reReview && f.line && priorKeys.has(`${f.file}:${f.line}`)) continue; // already flagged in an open thread
        const lines = commentable.get(f.file);
        if (f.severity !== 'praise' && f.line && lines?.has(f.line)) {
          // A multi-line suggestion needs every line of its range on the diff; if
          // the start line is not commentable, fall back to a single-line anchor.
          const multiLine = f.endLine != null && f.endLine > f.line && lines.has(f.endLine);
          placed.push({
            path: f.file,
            line: multiLine ? f.endLine! : f.line,
            side: 'RIGHT',
            body: inlineBody(f),
            ...(multiLine ? { start_line: f.line, start_side: 'RIGHT' as const } : {}),
          });
        } else unplaced.push(f); // praise (and unanchorable findings) stay in the summary only
      }

      // Verdict: a new blocker requests changes; otherwise, if prior findings are
      // still open or these commits introduced a warning, comment; only when
      // everything is addressed and nothing new was found does it Approve. This is
      // what makes a converging PR end at "Approved" instead of looping.
      const verdict: ReviewVerdict =
        result.findings.some((f) => f.severity === 'blocker') ? 'request_changes'
        : (remaining.length || result.findings.some((f) => f.severity === 'warning')) ? 'comment'
        : 'approve';
      const event = reviewCfg.verdicts ? verdictEvent(verdict) : 'COMMENT';
      // Submit a review when there are inline notes, or when the verdict itself is
      // meaningful (approve / request changes). A bare Comment with nothing inline
      // adds no value beyond the summary comment, so we skip that case.
      if (placed.length || event !== 'COMMENT') {
        try {
          await github.createReviewWithComments(prNumber, renderReviewStub(verdict, ctx.model), placed, event);
        } catch (e) {
          console.error('[review] inline/verdict post failed, folding into summary:', (e as Error).message);
          unplaced = result.findings.filter((f) => !(reReview && f.line && priorKeys.has(`${f.file}:${f.line}`)));
          placed = [];
        }
      }
      await editOrComment(github, prNumber, progressId, renderSummaryComment(result, ctx.model, unplaced, { reReview, placedCount: placed.length, ...(large ? { largeAdds: adds, largeThreshold: cfg.maxAdds } : {}) }));
      console.log(`[review] ${repoFullName}#${prNumber} ${event} posted (${placed.length} inline, ${unplaced.length} summary${reReview ? `, ${fixed.length} fixed, ${remaining.length} still open` : ''})`);

      // On a re-review, post a fresh delta comment (so the author gets a
      // notification) listing what was fixed, what remains, and what these commits
      // newly introduced.
      if (reReview) {
        const newFindings = result.findings.filter((f) => f.severity !== 'praise' && !priorKeys.has(`${f.file}:${f.line ?? ''}`));
        await github.postIssueComment(prNumber, renderReReviewDelta({ fixed, remaining, newFindings, placedCount: placed.length, model: ctx.model })).catch((e) => {
          console.error('[review] re-review delta failed:', (e as Error).message);
        });
      }
      await recordActivity(accountLogin, repoFullName, 'review', String(prNumber), { prNumber, ...(result.usage ? { usage: result.usage } : {}), ...(typeof result.costUsd === 'number' ? { costUsd: result.costUsd } : {}), model: ctx.model, note: `Reviewed PR #${prNumber}`, url: `https://github.com/${repoFullName}/pull/${prNumber}` });
    } catch (err) {
      console.error('[review] error:', (err as Error).message);
    }
  }

  /** A human @-mentioned quellbot in a PR comment: reply conversationally, grounded in the diff. */
  async function processPrCommentReply(payload: WebhookPayload, questionOverride?: string): Promise<void> {
    const owner = payload.repository?.owner?.login;
    const repo = payload.repository?.name;
    const prNumber = payload.issue?.number;
    const installationId = payload.installation?.id;
    const question = questionOverride ?? payload.comment?.body ?? '';
    const commenter = payload.comment?.user?.login ?? '';
    if (!owner || !repo || !prNumber || !installationId || !appId || !privateKey) return;
    if (commenter.endsWith('[bot]')) return; // never reply to bots (including ourselves)
    const repoFullName = `${owner}/${repo}`;
    const accountLogin = tenant.accountForInstallation(installationId) ?? owner;
    if (!tenant.getPrReview(accountLogin).on) return;
    if (!tenant.isRepoEnabled(repoFullName)) return;
    try {
      const jwt = mintAppJwt(appId, privateKey, Math.floor(clock.now().getTime() / 1000));
      const { token } = await createInstallationToken(jwt, installationId);
      const github = new RestGitHubClient({ owner, repo, token });
      // Budget first: resolving the context refreshes a rotating codex chain, and a
      // run we are about to refuse should not spend a rotation.
      if (await budgetGate.overMonthlyCap(accountLogin, installationId, repoFullName)) {
        await github.postIssueComment(prNumber, `I've reached this account's monthly budget cap, so I'm holding off until it resets or the cap is raised in the console.\n\n<sub>quellbot · advisory.</sub>`).catch(() => {});
        console.log(`[review] reply skipped (budget cap) on ${repoFullName}#${prNumber}`);
        return;
      }
      const prData = await github.getPullRequest(prNumber);
      const files = await github.listPullFiles(prNumber);
      const ctx = await reviewContext(github, accountLogin, repoFullName, prData.base?.ref);
      if (!ctx) return;
      let thread = '';
      try {
        const cs = await github.listIssueComments(prNumber);
        thread = cs.map((c) => `${c.user?.login ?? '?'}: ${c.body ?? ''}`).join('\n\n---\n\n');
      } catch { /* thread context is best-effort */ }
      const answer = await answerComment(ctx.cred, ctx.model, { title: prData.title, body: prData.body ?? '', diff: collectDiff(files, 150_000), ...(ctx.conventions ? { conventions: ctx.conventions } : {}), ...(thread ? { thread } : {}), question }, ctx.run);
      if (!answer) return;
      await github.postIssueComment(prNumber, `${answer.text}\n\n<sub>quellbot · advisory · model \`${ctx.model}\`.</sub>`);
      console.log(`[review] replied to @mention on ${repoFullName}#${prNumber}`);
      await recordActivity(accountLogin, repoFullName, 'reply', String(prNumber), { prNumber, ...(answer.usage ? { usage: answer.usage } : {}), ...(typeof answer.costUsd === "number" ? { costUsd: answer.costUsd } : {}), model: ctx.model, note: `Replied on PR #${prNumber}`, url: `https://github.com/${repoFullName}/pull/${prNumber}` });
    } catch (err) {
      console.error('[review] comment reply error:', (err as Error).message);
    }
  }

  /** A human @-mentioned quellbot on an inline review comment: reply in that thread. */
  async function processReviewCommentReply(payload: WebhookPayload): Promise<void> {
    const owner = payload.repository?.owner?.login;
    const repo = payload.repository?.name;
    const prNumber = payload.pull_request?.number;
    const installationId = payload.installation?.id;
    const c = payload.comment;
    const question = c?.body ?? '';
    const commenter = c?.user?.login ?? '';
    if (!owner || !repo || !prNumber || !installationId || !appId || !privateKey || !c?.id) return;
    if (commenter.endsWith('[bot]')) return;
    const repoFullName = `${owner}/${repo}`;
    const accountLogin = tenant.accountForInstallation(installationId) ?? owner;
    if (!tenant.getPrReview(accountLogin).on) return;
    if (!tenant.isRepoEnabled(repoFullName)) return;
    try {
      const jwt = mintAppJwt(appId, privateKey, Math.floor(clock.now().getTime() / 1000));
      const { token } = await createInstallationToken(jwt, installationId);
      const github = new RestGitHubClient({ owner, repo, token });
      // Budget first: resolving the context refreshes a rotating codex chain.
      if (await budgetGate.overMonthlyCap(accountLogin, installationId, repoFullName)) {
        await github.replyToReviewComment(prNumber, c.in_reply_to_id ?? c.id, `I've reached this account's monthly budget cap, so I'm holding off until it resets or the cap is raised in the console.\n\n<sub>quellbot · advisory.</sub>`).catch(() => {});
        console.log(`[review] inline reply skipped (budget cap) on ${repoFullName}#${prNumber}`);
        return;
      }
      const prData = await github.getPullRequest(prNumber);
      const files = await github.listPullFiles(prNumber);
      const ctx = await reviewContext(github, accountLogin, repoFullName, prData.base?.ref);
      if (!ctx) return;
      let thread = '';
      try {
        const all = await github.listReviewComments(prNumber);
        const rootId = c.in_reply_to_id ?? c.id;
        thread = all
          .filter((x) => x.id === rootId || x.in_reply_to_id === rootId)
          .sort((a, b) => a.id - b.id)
          .map((x) => `${x.user?.login ?? '?'}: ${x.body ?? ''}`)
          .join('\n\n---\n\n');
      } catch { /* thread context is best-effort */ }
      const q = `On \`${c.path ?? '(file)'}\`:\n\`\`\`diff\n${(c.diff_hunk ?? '').slice(0, 4000)}\n\`\`\`\nThe comment: ${question}`;
      const answer = await answerComment(ctx.cred, ctx.model, { title: prData.title, body: prData.body ?? '', diff: collectDiff(files, 120_000), ...(ctx.conventions ? { conventions: ctx.conventions } : {}), ...(thread ? { thread } : {}), question: q }, ctx.run);
      if (!answer) return;
      await github.replyToReviewComment(prNumber, c.in_reply_to_id ?? c.id, `${answer.text}\n\n<sub>quellbot · advisory.</sub>`);
      console.log(`[review] replied to review-comment mention on ${repoFullName}#${prNumber}`);
      await recordActivity(accountLogin, repoFullName, 'reply', String(prNumber), { prNumber, ...(answer.usage ? { usage: answer.usage } : {}), ...(typeof answer.costUsd === "number" ? { costUsd: answer.costUsd } : {}), model: ctx.model, note: `Replied inline on PR #${prNumber}`, url: `https://github.com/${repoFullName}/pull/${prNumber}` });
    } catch (err) {
      console.error('[review] review-comment reply error:', (err as Error).message);
    }
  }

  /** Background: a release was published. Draft categorized notes as an advisory commit comment on the tag. Never edits the release. */
  async function processRelease(payload: WebhookPayload): Promise<void> {
    const owner = payload.repository?.owner?.login;
    const repo = payload.repository?.name;
    const rel = payload.release;
    const installationId = payload.installation?.id;
    if (!owner || !repo || !rel?.tag_name || !installationId || !appId || !privateKey) return;
    const repoFullName = `${owner}/${repo}`;
    const accountLogin = tenant.accountForInstallation(installationId) ?? owner;
    if (!tenant.isRepoEnabled(repoFullName)) return;
    try {
      const jwt = mintAppJwt(appId, privateKey, Math.floor(clock.now().getTime() / 1000));
      const { token } = await createInstallationToken(jwt, installationId);
      const github = new RestGitHubClient({ owner, repo, token });
      // Previous non-draft tag = the baseline for "what changed".
      const releases = await github.listReleases(10);
      const prev = releases.find((r) => !r.draft && r.tag_name !== rel.tag_name)?.tag_name;
      if (!prev) { console.log(`[release] ${repoFullName} ${rel.tag_name}: no previous release; skipping notes`); return; }
      const commits = await github.listCommitsBetween(prev, rel.tag_name);
      if (!commits.length) { console.log(`[release] ${repoFullName} ${rel.tag_name}: no commits since ${prev}; skipping`); return; }
      const ctx = await reviewContext(github, accountLogin, repoFullName);
      if (!ctx) { console.log('[release] no credential; skipping'); return; }
      const userContent = releaseNotesUserPrompt({ tag: rel.tag_name, name: rel.name, previousTag: prev, commits });
      const res = await ctx.run(ctx.cred, ctx.model, SYSTEM_RELEASE, userContent);
      if (!res?.text.trim()) { console.log('[release] model returned no notes; skipping'); return; }
      const tagSha = (await github.getCommit(rel.tag_name).catch(() => null)) ? rel.tag_name : null;
      const body = [
        `### quellbot · release notes draft for ${rel.tag_name}`,
        '',
        res.text.trim(),
        '',
        `<sub>Drafted from ${commits.length} commit(s) since ${prev} · advisory only, paste into the release if useful.${rel.html_url ? ` <a href="${rel.html_url}">View the release</a>.` : ''}</sub>`,
      ].join('\n');
      if (tagSha) await github.createCommitComment(rel.tag_name, body);
      console.log(`[release] ${repoFullName} ${rel.tag_name}: notes drafted (${commits.length} commits since ${prev})`);
      await recordActivity(accountLogin, repoFullName, 'review', rel.tag_name, { ...(res.usage ? { usage: res.usage } : {}), ...(typeof res.costUsd === 'number' ? { costUsd: res.costUsd } : {}), model: ctx.model, note: `Drafted release notes for ${rel.tag_name}`, ...(rel.html_url ? { url: rel.html_url } : {}) });
    } catch (err) {
      console.error('[release] error:', (err as Error).message);
    }
  }

  /** Background: a workflow run failed. Read the failed jobs/logs, explain the likely cause, and comment. */
  async function processCiFailure(payload: WebhookPayload): Promise<void> {
    const owner = payload.repository?.owner?.login;
    const repo = payload.repository?.name;
    const run = payload.workflow_run;
    const installationId = payload.installation?.id;
    if (!owner || !repo || !run?.id || !installationId || !appId || !privateKey) return;
    const repoFullName = `${owner}/${repo}`;
    repoNames.set(String(payload.repository?.id ?? 0), repoFullName);
    void store.rememberRepoName(BigInt(payload.repository?.id ?? 0), repoFullName);

    const accountLogin = tenant.accountForInstallation(installationId) ?? owner;
    if (!tenant.getCiTriage(accountLogin).on) return;
    if (!tenant.isRepoEnabled(repoFullName)) return;
    // Budget cap: skip triage for a metered account over its monthly cap.
    if (await budgetGate.overMonthlyCap(accountLogin, installationId, repoFullName)) {
      console.log(`[ci] ${repoFullName} triage skipped: monthly budget cap reached for ${accountLogin}`);
      return;
    }

    try {
      const jwt = mintAppJwt(appId, privateKey, Math.floor(clock.now().getTime() / 1000));
      const { token } = await createInstallationToken(jwt, installationId);
      const github = new RestGitHubClient({ owner, repo, token });

      const jobs = await github.listWorkflowJobs(run.id);
      const failedJobs = jobs.filter((j) => j.conclusion === 'failure');
      if (!failedJobs.length) { console.log(`[ci] ${repoFullName} run ${run.id} failed but no failed job found; skipping`); return; }
      const failedSummary = failedJobs
        .map((j) => {
          const steps = (j.steps ?? []).filter((s) => s.conclusion === 'failure').map((s) => s.name);
          return `- ${j.name}${steps.length ? `: ${steps.join(', ')}` : ''}`;
        })
        .join('\n');
      const logs = await github.getJobLogs(failedJobs[0]!.id);

      // CI vs CD: an OPEN PR on the head commit means CI (comment on the PR). A merge commit
      // on the default branch with no open PR means CD (notify on the commit, no fix offer).
      let prNum: number | undefined;
      try {
        const pulls = run.head_sha ? await github.listPullsForSha(run.head_sha) : [];
        prNum = pulls.find((pp) => pp.state === 'open')?.number ?? run.pull_requests?.map((pp) => pp.number).find(Boolean);
      } catch {
        prNum = run.pull_requests?.[0]?.number;
      }
      const kind: 'ci' | 'cd' = prNum ? 'ci' : 'cd';
      let diff = '';
      let changeTitle: string | undefined;
      if (prNum) {
        const prData = await github.getPullRequest(prNum).catch(() => null);
        changeTitle = prData?.title;
        diff = collectDiff(await github.listPullFiles(prNum).catch(() => []), 60_000);
      } else if (run.head_sha) {
        const c = await github.getCommit(run.head_sha).catch(() => null);
        changeTitle = c?.message?.split('\n')[0];
        diff = collectDiff(c?.files ?? [], 60_000);
      }

      const ctx = await reviewContext(github, accountLogin, repoFullName, run.head_branch);
      if (!ctx) { console.log('[ci] no credential; skipping'); return; }
      console.log(`[ci] ${repoFullName} run ${run.id} triaging (${failedJobs.length} failed job(s), model ${ctx.model})`);
      const analysis = await analyzeCiFailure(ctx.cred, ctx.model, {
        workflow: run.name ?? 'CI',
        failed: failedSummary,
        logTail: logs,
        branch: run.head_branch ?? '',
        sha: run.head_sha ?? '',
        ...(changeTitle ? { changeTitle } : {}),
        ...(diff ? { diff } : {}),
        ...(ctx.conventions ? { conventions: ctx.conventions } : {}),
      }, ctx.run);
      if (!analysis) { console.log('[ci] model returned no triage; skipping'); return; }
      const body = renderCiComment(analysis.text, ctx.model, run.html_url ?? '', kind);
      if (prNum) await github.createIssueComment(prNum, body);
      else if (run.head_sha) await github.createCommitComment(run.head_sha, body);
      console.log(`[ci] ${repoFullName} run ${run.id} triaged (${kind}) -> ${prNum ? `PR #${prNum}` : `commit ${(run.head_sha ?? '').slice(0, 7)}`}`);
      await recordActivity(accountLogin, repoFullName, 'ci_triage', prNum ? String(prNum) : (run.head_sha ?? '').slice(0, 7), { ...(prNum ? { prNumber: prNum } : {}), ...(analysis.usage ? { usage: analysis.usage } : {}), ...(typeof analysis.costUsd === "number" ? { costUsd: analysis.costUsd } : {}), model: ctx.model, note: `Triaged failed ${run.name ?? 'CI'}`, ...(run.html_url ? { url: run.html_url } : {}) });
    } catch (err) {
      console.error('[ci] error:', (err as Error).message);
    }
  }

  /**
   * A pull request was closed or reopened: write that onto the run that opened it.
   *
   * The run's `status` says it ENDED in a pull request, which is true forever and
   * says nothing about whether anyone still has to look at it. This is the half
   * that moves, and keeping it current here is what stops the console asking for
   * a review of something merged days ago.
   *
   * The update is scoped to the delivery's own installation, so a payload naming
   * some other tenant's repository id matches nothing rather than rewriting their
   * row. Best-effort and never throws: a failed write leaves the row as it is and
   * the console's own re-check picks it up.
   */
  async function recordPrOutcome(payload: WebhookPayload): Promise<void> {
    const state = routePrOutcome('pull_request', payload);
    const installationId = payload.installation?.id;
    const repoId = payload.repository?.id;
    const prNumber = payload.pull_request?.number ?? payload.number;
    if (!state || !installationId || !repoId || !prNumber) return;
    try {
      await store.setPrState({
        installationId: BigInt(installationId), repoId: BigInt(repoId), prNumber, state, at: clock.now(),
      });
    } catch (e) {
      console.log(`[pr-state] #${prNumber}: ${(e as Error).message}`);
    }
  }
  return { recordPrOutcome, processPrReview, processPrCommentReply, processReviewCommentReply, processRelease, processCiFailure, labelNewIssue, processTrigger };
}
