/**
 * Build: a triggered issue gets a plan, then (straight away or after `/build`)
 * a fix run on the account's runner that ends in a pull request.
 *
 * Planning is not optional. Every triggered issue gets a plan posted on it
 * before a line of code is written, so what is about to happen is readable and
 * reviewable. What IS optional is whether the build follows straight after
 * (auto-build) or waits for a maintainer to reply `/build`.
 */
import { validateConfig } from '../../config/schema.ts';
import { canTrigger } from '../../domain/types.ts';
import { executeRun } from '../../orchestrator/run.ts';
import { evaluateTrigger, invalidConfigComment, monthKey } from '../../orchestrator/trigger.ts';
import type { CredentialProvider, RunnerBackend, TriggerSource } from '../../ports/index.ts';
import { logger } from '../../shared/log.ts';
import { loadConventions } from '../shared/conventions.ts';
import { defaultModel } from '../../lanes/model-catalog.ts';
import { findPlan, isQuellbotComment, renderPlanComment } from './plan-comment.ts';
import { resolveFreshCodexCredential } from '../../tenant/codex-refresh.ts';
import { credentialFromSecret, isMeteredKind, resolveRunCredential } from '../../tenant/credentials.ts';
import type { WebhookPayload } from '../../webhooks/payload.ts';
import { activityRecorder } from '../shared/activity.ts';
import { advisoryFooter, renderComment } from '../shared/comment.ts';
import type { FeatureDeps } from '../shared/deps.ts';
import { webhookTarget } from '../shared/preamble.ts';
import { planAndBuildModel } from '../shared/repo-config.ts';
import { acknowledgeRun, replyAlreadyRunning } from './ack.ts';
import { runPlan } from './plan.ts';

const log = logger('build');

export interface BuildFeature {
  /** Plan and build for a routed trigger. Background work: never throws. */
  handleTrigger(event: string, source: TriggerSource, guidance: string | null, payload: WebhookPayload): Promise<void>;
}

const money = (cents: number): string => `$${(cents / 100).toFixed(2)}`;

export function createBuildFeature(deps: FeatureDeps): BuildFeature {
  const { tenant, store, gatewayTokens, activity, credential, clock, defaults, notify, runners, config } = deps;
  const { publicUrl, botHandle } = config;
  const recordActivity = activityRecorder(activity);

  /**
   * Issues currently being planned, as `repo#number`.
   *
   * evaluateTrigger coalesces concurrent BUILDS, but planning happens before it,
   * so without this two quick `/build`s would each pay for a plan and post two
   * plan comments. In-process is the right scope: the control plane is one
   * always-on machine, the same place the run registry already lives.
   */
  const planningNow = new Set<string>();

  async function handleTrigger(_event: string, source: TriggerSource, guidance: string | null, payload: WebhookPayload): Promise<void> {
    const t = await webhookTarget(deps, payload, payload.issue?.number, {
      remember: true,
      onSkip: (why, repoFullName) => {
        if (why === 'missing') log.warn('missing owner/repo/issue/installation or App creds; skipping');
        else log.info(`${repoFullName} is disabled; skipping`);
      },
    });
    if (!t) return;
    const { owner, repo, repoFullName, repoId, installationId, accountLogin, subject: issueNumber } = t;
    // Actor: for a slug-on-open trigger it is the issue author; for a command
    // it is whoever performed the action (sender).
    const actorLogin =
      source === 'slug_pattern' ? (payload.issue?.user?.login ?? '') : (payload.sender?.login ?? payload.issue?.user?.login ?? '');
    // The credential resolves repo override -> account -> deployment.
    const budget = tenant.getBudget(accountLogin, defaults);
    const resolved = resolveRunCredential(tenant, credential, accountLogin, repoFullName);
    const runCredential: CredentialProvider = resolved ? resolved.provider : credential;
    // Which model lane this fix runs on (repo override -> account default -> claude).
    const runLane = tenant.getLane(accountLogin, repoFullName);
    // Refresh the rotating ChatGPT chain before handing it to a run, and
    // surface a latched rejection instead of failing with "login failed".
    const codexResolved = runLane === 'codex' ? await resolveFreshCodexCredential(tenant, accountLogin) : { status: 'none' as const };
    const codexCred = codexResolved.status === 'ok' ? codexResolved.cred : null;
    const runEffort = runLane === 'codex' ? tenant.resolveCodexEffort(accountLogin, repoFullName) : undefined;
    // Flat/prepaid credit (a Claude subscription OAuth token, or a Codex run on a
    // ChatGPT/Codex login) is not metered by us, so the monthly dollar cap does
    // not apply; the per-run budget still bounds each run. A Codex run on an
    // OpenAI API key IS billed, so it is metered like any API key.
    const subsidizedRun = !isMeteredKind(runLane === 'codex' ? codexCred?.kind : runCredential.kind());
    const repoSettings = tenant.getRepoSettings(repoFullName);
    const placement = runners.resolve(accountLogin, repoFullName);

    try {
      const { github } = await deps.github.forRepo(installationId, owner, repo);

      // The codex lane needs a connected Codex account; refuse clearly rather than
      // silently falling back to a lane the user did not choose.
      if (runLane === 'codex' && !codexCred) {
        // Key the remedy off WHICH credential is in play: a rejected subscription
        // has no API-key dashboard to rotate in, it needs reconnecting.
        const body = renderComment({
          body:
            codexResolved.status === 'rejected'
              ? `OpenAI rejected this account's **ChatGPT connection**, so the Codex lane can't run. ChatGPT sessions expire and their refresh token rotates, so this one needs reconnecting: get the connect command under **Connections → Codex** in the console (${publicUrl.replace(/\/+$/, '')}/app/connections), run it, then re-trigger.`
              : 'This repository is set to the **Codex lane**, but no Codex (OpenAI) account is connected. Connect one in the console under **Connections → Codex**, or switch the repo back to the Claude lane, then re-trigger.',
        });
        await github.createIssueComment(issueNumber, body).catch(() => {});
        log.info(`${owner}/${repo}#${issueNumber} refused: codex ${codexResolved.status} for @${accountLogin}`);
        return;
      }
      const modelToken = runLane === 'codex' ? codexCred!.secret : runCredential.secret();
      const modelKind = runLane === 'codex' ? codexCred!.kind : runCredential.kind();
      // The trigger check and the run see the credential this lane runs on. A
      // Codex-only account has no Claude credential at all, so checking the
      // Claude one refused every build after its plan had already been posted.
      const laneCredential: CredentialProvider<string> =
        runLane === 'codex' ? credentialFromSecret(codexCred!.secret, codexCred!.kind) : runCredential;
      // There is no fallback anywhere below: without a runner and a credential
      // the fix does not run, and the issue says why.
      if (!placement.ok && placement.reason === 'not_connected' && config.runnerBackend === 'docker') {
        await github
          .createIssueComment(
            issueNumber,
            renderComment({
              body: "This deployment's **Docker runner** is not set up, so I can't run fixes here. Whoever runs this quellbot needs to fix its `DOCKER_HOST` setting (see the server log), then re-trigger.",
            }),
          )
          .catch(() => {});
        log.info(`${owner}/${repo}#${issueNumber} refused: the Docker runner is not set up`);
        return;
      }
      if (!placement.ok && placement.reason === 'not_connected') {
        await github
          .createIssueComment(
            issueNumber,
            renderComment({
              body: "There is no **Fly.io runner** for this repository, so I can't run fixes here. Fixes run in ephemeral Fly Machines: connect one in the console under **Connections → Fly.io** (API token, sandbox app, and image ref), or set the deployment's `FLY_API_TOKEN`, `FLY_SANDBOX_APP` and `SANDBOX_IMAGE_DIGEST`, then re-trigger.",
            }),
          )
          .catch(() => {});
        log.info(`${owner}/${repo}#${issueNumber} refused: no Fly runner for @${accountLogin}`);
        return;
      }
      if (placement.ok && !modelToken) {
        await github
          .createIssueComment(
            issueNumber,
            renderComment({
              body: "There is no model credential available for this run, so I can't run fixes here. Connect one in the console under **Connections**, then re-trigger.",
            }),
          )
          .catch(() => {});
        log.info(`${owner}/${repo}#${issueNumber} refused: no model credential for @${accountLogin}`);
        return;
      }
      if (!placement.ok || !modelToken) {
        await github
          .createIssueComment(
            issueNumber,
            renderComment({
              body: "This deployment has no working **runner**, so I can't run fixes here. Whoever runs this quellbot needs to finish its runner setup (see the server log), then re-trigger.",
            }),
          )
          .catch(() => {});
        log.info(`${owner}/${repo}#${issueNumber} refused: no runner (RUNNER_BACKEND=${config.runnerBackend})`);
        return;
      }
      const defaultBranch = await github.getDefaultBranch(repoId);
      /** Say on the issue that the monthly cap held the work, and raise the alert. */
      const refuseOverCap = async (): Promise<void> => {
        await github
          .createIssueComment(
            issueNumber,
            renderComment({
              body: `This account has reached its **${money(budget.monthlyCapCents)} monthly cap**, so I did not start a run. Raise the cap in the console under **Usage**, then re-trigger.`,
            }),
          )
          .catch(() => {});
        await notify(
          accountLogin,
          'budget_cap_reached',
          `Monthly cap of ${money(budget.monthlyCapCents)} reached; a run on ${repoFullName}#${issueNumber} was refused.`,
          { repo: repoFullName },
        );
      };
      log.info(`${owner}/${repo}#${issueNumber} via ${source} by @${actorLogin}`);

      // Planning spends tokens and speaks in quellbot's voice on the issue, so it
      // is a run and gets the same authorization as one. Doing it here rather than
      // leaving it to evaluateTrigger below matters: otherwise anyone could open
      // issues titled "fix: ..." and make the account pay to plan them before the
      // refusal lands. evaluateTrigger still re-checks for the build itself.
      //
      // The same rule as orchestrator/trigger.ts, with no exception: an issue
      // author without write access starts nothing, not even a plan.
      const planActorOk = await github
        .resolveActorPermission(repoId, actorLogin)
        .then(canTrigger)
        .catch(() => false); // fail CLOSED: an unreadable permission is not permission
      if (!planActorOk) {
        log.info(`${repoFullName}#${issueNumber}: @${actorLogin} lacks write access; nothing started`);
        return;
      }
      const rawRepoConfig = await github.fetchConfig(repoId, defaultBranch).catch(() => null);
      const validated = validateConfig(rawRepoConfig ?? { version: 1 });
      if (validated.ok && validated.warnings.length) {
        for (const w of validated.warnings) log.warn(`${repoFullName} quellbot.yml: ${w.path} ${w.message}`);
      }
      // An invalid file refuses the build before a plan is paid for, and says
      // why on the issue: running on the defaults instead would quietly ignore
      // whatever the maintainer was trying to set.
      if (!validated.ok) {
        await github.createIssueComment(issueNumber, renderComment({ body: invalidConfigComment(validated.error) })).catch(() => {});
        log.info(`${repoFullName}#${issueNumber} refused: quellbot.yml ${validated.error.path} ${validated.error.message}`);
        return;
      }

      // What a runner clones with: read-only, for this repository alone, and
      // never the control plane's own token. Minted once, on first use, and
      // only after the actor has passed the check above.
      let minted: Promise<string> | null = null;
      const cloneToken = (): Promise<string> => (minted ??= deps.github.cloneToken(installationId, repo));

      // --- plan, then build ------------------------------------------------
      const existingComments = await github.listIssueComments(issueNumber).catch(() => []);
      const existingPlan = findPlan(existingComments, (c) => isQuellbotComment(c, botHandle));
      const autoBuild = tenant.autoBuildEnabled(accountLogin, repoFullName);
      const planKey = `${repoFullName}#${issueNumber}`;
      // The plan and its build run on the same model: the file's run.modelTier
      // on the Claude lane, otherwise the console's choice (lane-aware: a codex
      // run must never get a Claude id, or `codex -m` rejects it).
      const runModel = planAndBuildModel(
        validated.config,
        runLane,
        tenant.resolveLaneModel(accountLogin, repoFullName, runLane, defaultModel('claude')),
      );

      let planText = existingPlan?.text ?? null;
      if (!planText) {
        if (planningNow.has(planKey)) {
          // Two triggers landing together must not each pay for a plan and post
          // two plan comments. evaluateTrigger coalesces builds, but planning
          // happens before it, so this is the guard for that half.
          log.info(`${planKey}: already planning; coalescing`);
          return;
        }
        // A plan is a model call on the account's credential, so the monthly
        // cap holds it exactly as it holds the build.
        if (await t.overCap()) {
          await refuseOverCap();
          log.info(`${planKey}: monthly cap reached; not planning`);
          return;
        }
        const conventions = await loadConventions(github);
        planningNow.add(planKey);
        const planned = await runPlan(runners, {
          accountLogin,
          repoFullName,
          lane: runLane,
          cred: { kind: modelKind, secret: modelToken },
          model: runModel,
          effort: runEffort,
          baseBranch: defaultBranch,
          cloneToken: await cloneToken(),
          issue: { number: issueNumber, title: payload.issue?.title ?? '', body: payload.issue?.body },
          guidance,
          conventions,
        }).finally(() => planningNow.delete(planKey));
        if (!planned) {
          await github
            .createIssueComment(
              issueNumber,
              renderComment({
                body: 'I could not produce a plan for this issue. That is usually a runner or credential problem rather than the issue itself, so check **Connections** in the console, then comment `/build` to retry.',
                footer: advisoryFooter(),
              }),
            )
            .catch(() => {});
          return;
        }
        planText = planned.text;

        // `/build` is an explicit act by someone with write access, so it IS the
        // approval: it builds even on an account that makes slug triggers wait.
        // Only an automatic slug trigger is subject to auto-build.
        const waitForApproval = !autoBuild && source !== 'command';
        await github
          .createIssueComment(
            issueNumber,
            renderPlanComment({
              plan: planText,
              issueNumber,
              model: runModel || 'default',
              awaitingApproval: waitForApproval,
            }),
          )
          .catch(() => {});
        void recordActivity(accountLogin, repoFullName, 'hotfix', String(issueNumber), {
          costUsd: planned.costUsd,
          model: runModel ?? '',
          note: waitForApproval ? `Planned #${issueNumber}; awaiting /build.` : `Planned #${issueNumber}.`,
        });
        if (waitForApproval) {
          log.info(`${planKey}: plan posted, awaiting /build`);
          return;
        }
      } else if (source !== 'command') {
        // A plan already exists and nobody asked for anything. Re-running the
        // build off the back of an automatic trigger would rebuild work that is
        // already in flight or already approved, so stop.
        log.info(`${planKey}: a plan already exists; waiting for /build`);
        return;
      }

      // Review/CI/reply spend this month counts against the monthly cap too, so a
      // fix run sees the full picture (best-effort; a query error never blocks).
      const activitySpentCents = subsidizedRun ? 0 : await activity.monthlySpend(accountLogin, monthKey(clock.now())).catch(() => 0);
      const decision = await evaluateTrigger(
        {
          deliveryGuid: `wh-${owner}-${repo}-${issueNumber}-${clock.now().getTime()}`,
          installationId: BigInt(installationId),
          repoId,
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
          // The same model the plan ran on. Codex's platform default ('') lets
          // codex pick.
          model: runModel,
        },
        { store, github, credential: laneCredential, clock },
      );
      log.info(`trigger verdict: ${decision.verdict}`);
      if (!decision.accepted) {
        if (decision.verdict === 'refused_budget') {
          await refuseOverCap();
        } else if (decision.verdict === 'coalesced') {
          // The active-run index already stopped the duplicate. Saying nothing about
          // it is what made one run look like two racing.
          await replyAlreadyRunning(github, issueNumber, publicUrl);
        } else if (decision.comment) {
          // Every other refusal (config, state, permission, credential) can land
          // after the plan was posted, so the issue says why no build followed.
          await github.createIssueComment(issueNumber, renderComment({ body: decision.comment })).catch(() => {});
        }
        return;
      }

      const runner: RunnerBackend = runners.fixRunner(placement, {
        accountLogin,
        lane: runLane,
        effort: runEffort,
        cred: { kind: modelKind, secret: modelToken },
        cloneToken: await cloneToken(),
        github,
        extraEnv: repoSettings.env,
      });

      // Acknowledge before the machine exists: creating and booting an ephemeral
      // Fly machine takes seconds, and until this lands the issue looks untouched.
      await acknowledgeRun(github, store, repoId, issueNumber, decision.accepted.runId);

      // The plan travels apart from the maintainer's guidance: the guidance is an
      // instruction from someone with write access, the plan is an earlier model
      // step's output, and the build prompt fences it as data.
      const terminal = await executeRun(
        {
          runId: decision.accepted.runId,
          repoFullName,
          config: decision.accepted.config,
          guidance: decision.accepted.guidance,
          plan: planText,
        },
        { store, github, runner, gatewayTokens, credential: laneCredential, clock },
      );
      log.info(`terminal: ${terminal.status}${terminal.prNumber ? ` (PR #${terminal.prNumber})` : ''}`);
      const abort = terminal.abortReason;
      const runId = decision.accepted.runId;
      if (abort === 'credential_invalid')
        await notify(
          accountLogin,
          'credential_invalid',
          `A run on ${repoFullName}#${issueNumber} was stopped: the connected Claude token is no longer valid. Reconnect it in Connections.`,
          { repo: repoFullName, runId },
        );
      else if (abort === 'rate_limited')
        await notify(accountLogin, 'rate_limited', `A run on ${repoFullName}#${issueNumber} hit an Anthropic rate or usage limit.`, {
          repo: repoFullName,
          runId,
        });
      else if (abort === 'budget_exceeded' || abort === 'runaway_stopped')
        await notify(accountLogin, 'run_failed', `A run on ${repoFullName}#${issueNumber} was stopped by the per-run safety limit.`, {
          repo: repoFullName,
          runId,
        });
    } catch (err) {
      log.error('run failed', { err });
    }
  }

  return { handleTrigger };
}
