# Code tour

A guided walk through the repository for a new contributor. It follows one webhook, an issue titled `fix: the importer crashes on an empty CSV`, from the moment GitHub sends it to the moment a pull request exists, naming the file and function at every step. Then it points at the parts you can change with only the unit tests to guide you.

Open the files as you read; every path below links to it on GitHub.

## The map

```mermaid
flowchart TB
  main["src/server/main.ts<br/>composition root"] --> srv["src/http/server.ts<br/>route table"]
  srv --> hook["src/http/routes/github-webhook.ts<br/>verify, dedupe, owner"]
  hook --> route["src/webhooks/route.ts<br/>routeWebhook"]
  route --> feats["src/features/index.ts<br/>createFeatures"]
  feats --> build["src/features/build/index.ts<br/>handleTrigger"]
  build --> plan["src/features/build/plan.ts<br/>runPlan"]
  build --> trig["src/orchestrator/trigger.ts<br/>evaluateTrigger"]
  build --> run["src/orchestrator/run.ts<br/>executeRun"]
  plan --> sel["src/adapters/runner/select.ts<br/>promptRun"]
  run --> fixb["src/adapters/runner/fix-backend.ts<br/>SandboxFixBackend"]
  sel --> sr["src/adapters/runner/sandbox-runner.ts<br/>SandboxRunner"]
  fixb --> sr
  sr --> box["sandbox/entrypoint.sh<br/>in the runner"]
  run --> gate["src/domain/policy.ts<br/>runPolicyGate"]
  run --> gh["src/adapters/github/rest-client.ts<br/>stageCommit, pushBranch,<br/>openPullRequest"]
  class gate accent
  class build accent
```

## 1. Boot

[`src/server/main.ts`](https://github.com/abdulmunimjemal/quellbot/blob/main/src/server/main.ts) is the only file that touches `process.env`. In order, it:

1. reads every setting with `loadServerConfig` from [`src/config/server-env.ts`](https://github.com/abdulmunimjemal/quellbot/blob/main/src/config/server-env.ts), and exits listing every problem if one is wrong;
2. opens Postgres and applies the migrations through `openPersistence` ([`src/server/persistence.ts`](https://github.com/abdulmunimjemal/quellbot/blob/main/src/server/persistence.ts), [`src/db/migrate.ts`](https://github.com/abdulmunimjemal/quellbot/blob/main/src/db/migrate.ts));
3. ends any run a restart interrupted, with `reconcileInterruptedRuns` ([`src/orchestrator/reconcile.ts`](https://github.com/abdulmunimjemal/quellbot/blob/main/src/orchestrator/reconcile.ts)), before it accepts a webhook;
4. builds the GitHub clients (`createInstallationClients`), the runners (`createRunners`), the budget gate and the notifier, and hands them all to `createFeatures`;
5. builds the route table and calls `listen`.

Everything it wires takes its dependencies as parameters. That is the one habit that makes the rest testable: a test builds the same pieces with fakes.

## 2. The request arrives

[`src/http/server.ts`](https://github.com/abdulmunimjemal/quellbot/blob/main/src/http/server.ts) is a plain `node:http` server. `createHttpServer` sets the security headers on every response, then hands the request to the first route whose `matches` says yes. A route is just `{ matches, handle }`.

The webhook route is [`src/http/routes/github-webhook.ts`](https://github.com/abdulmunimjemal/quellbot/blob/main/src/http/routes/github-webhook.ts). Read its `handle` top to bottom; the order is the security contract:

```ts [src/http/routes/github-webhook.ts]
const verified = verifyWebhook(deps.secret, raw, headers);
if (!verified.ok) {
  await deps.store.bumpCounter('webhook_bad_signature');
  return json(res, 401, { error: verified.reason });
}
const fresh = await deps.store.claimDelivery(headers.deliveryGuid!);
if (!fresh) return json(res, 202, { status: 'duplicate_delivery' });
```

The signature is checked on the raw body before anything parses it ([`src/webhooks/verify.ts`](https://github.com/abdulmunimjemal/quellbot/blob/main/src/webhooks/verify.ts)), then the delivery id is claimed, then the payload is parsed, then the owner is checked against the accounts the instance serves ([`src/server/access.ts`](https://github.com/abdulmunimjemal/quellbot/blob/main/src/server/access.ts)). Only then is it routed.

## 3. Routing

[`src/webhooks/route.ts`](https://github.com/abdulmunimjemal/quellbot/blob/main/src/webhooks/route.ts) holds every routing decision. `routeWebhook` is pure: it takes the event name, the payload and two lookups, and returns the `202` body plus a list of `WebhookWork`. It starts nothing itself.

Our issue is `issues.opened`. It produces two pieces of work: `issue_labels`, because every new issue is labelled, and `build`, because `routeIssueEvent` finds the slug `fix:` at the start of the title with `detectSlugTrigger` ([`src/domain/slug.ts`](https://github.com/abdulmunimjemal/quellbot/blob/main/src/domain/slug.ts)). GitHub gets `{"status":"accepted_for_processing","source":"slug_pattern"}`.

Back in the route, each piece of work goes to `start`, which is the function `createFeatures` returned ([`src/features/index.ts`](https://github.com/abdulmunimjemal/quellbot/blob/main/src/features/index.ts)). It is a `switch` on `work.kind` that calls the right feature with `void`, so the work runs after the response is sent.

## 4. The feature preamble

[`src/features/build/index.ts`](https://github.com/abdulmunimjemal/quellbot/blob/main/src/features/build/index.ts) is the build feature. `handleTrigger` opens, like every feature, with `webhookTarget` from [`src/features/shared/preamble.ts`](https://github.com/abdulmunimjemal/quellbot/blob/main/src/features/shared/preamble.ts): it pulls the owner, repository, installation and account out of the payload, links the installation to its account, and returns `null` when the repository is disabled in the console. The result carries an `overCap()` the feature calls at the moment it would start spending.

Then it decides what it can run with: the lane (`tenant.getLane`), the credential (`resolveRunCredential` in [`src/tenant/credentials.ts`](https://github.com/abdulmunimjemal/quellbot/blob/main/src/tenant/credentials.ts)), and the runner (`runners.resolve`). A missing runner or credential is a comment on the issue and a `refused:` log line, never a fallback.

## 5. Permission, then the plan

Before a single token is spent, the actor's permission is read from GitHub and checked with `canTrigger` ([`src/domain/types.ts`](https://github.com/abdulmunimjemal/quellbot/blob/main/src/domain/types.ts)). An error reading it counts as no permission. The issue's author has write access here, so it goes on.

The feature mints the runner's clone token with `deps.github.cloneToken` ([`src/adapters/github/installation-client.ts`](https://github.com/abdulmunimjemal/quellbot/blob/main/src/adapters/github/installation-client.ts)): one repository, `contents: read`. Then `runPlan` ([`src/features/build/plan.ts`](https://github.com/abdulmunimjemal/quellbot/blob/main/src/features/build/plan.ts)) asks `runners.promptRun` for a run with the repository checked out, and builds the user message with `fence` from [`src/prompts/fence.ts`](https://github.com/abdulmunimjemal/quellbot/blob/main/src/prompts/fence.ts):

```ts [src/features/build/plan.ts]
return [
  `Issue #${opts.issueNumber}:`,
  fence('issue_title', opts.title),
  fence('issue_body', opts.body?.trim() || '(no description)'),
  opts.guidance?.trim() ? `\n${maintainerInstruction(opts.guidance.trim())}` : '',
  // ...
].join('\n');
```

The system prompt is `prompts/plan.md`, rendered once at load by `renderPrompt('plan')` ([`src/prompts/index.ts`](https://github.com/abdulmunimjemal/quellbot/blob/main/src/prompts/index.ts)).

## 6. A prompt run on a runner

`promptRun` lives in [`src/adapters/runner/select.ts`](https://github.com/abdulmunimjemal/quellbot/blob/main/src/adapters/runner/select.ts), the one place a runner is chosen. It returns a function bound to a `SandboxRunner` ([`src/adapters/runner/sandbox-runner.ts`](https://github.com/abdulmunimjemal/quellbot/blob/main/src/adapters/runner/sandbox-runner.ts)) on the Fly or Docker backend.

`SandboxRunner.startPrompt` registers the task in [`src/adapters/runner/task-registry.ts`](https://github.com/abdulmunimjemal/quellbot/blob/main/src/adapters/runner/task-registry.ts) under a random id and token, then asks the backend to start a sandbox whose environment carries the credential, `MODE=plan`, the clone token and two URLs. The backend is [`fly-machines.ts`](https://github.com/abdulmunimjemal/quellbot/blob/main/src/adapters/runner/fly-machines.ts) or [`docker.ts`](https://github.com/abdulmunimjemal/quellbot/blob/main/src/adapters/runner/docker.ts); both implement the same small `SandboxBackend` port: `start`, then a handle with `waitForExit`, `status` and `destroy`.

Inside the sandbox, [`sandbox/entrypoint.sh`](https://github.com/abdulmunimjemal/quellbot/blob/main/sandbox/entrypoint.sh) clones, fetches the prompt from `TASK_URL`, runs `claude -p` with write tools denied, and posts the text to `RESULT_URL`. That request lands in [`src/http/routes/runner-callbacks.ts`](https://github.com/abdulmunimjemal/quellbot/blob/main/src/http/routes/runner-callbacks.ts), which settles the task the feature is waiting on. The feature posts the plan comment ([`plan-comment.ts`](https://github.com/abdulmunimjemal/quellbot/blob/main/src/features/build/plan-comment.ts)).

## 7. Trigger evaluation

With auto-build on, the feature calls `evaluateTrigger` in [`src/orchestrator/trigger.ts`](https://github.com/abdulmunimjemal/quellbot/blob/main/src/orchestrator/trigger.ts). Every refusal is a named verdict, recorded in `trigger_events`: the issue must be open, `quellbot.yml` must validate (`validateConfig` in [`src/config/schema.ts`](https://github.com/abdulmunimjemal/quellbot/blob/main/src/config/schema.ts)), the permission is checked again, a credential must exist, the month's spend must be under the cap. Then `insertRunIfNoActive` claims the issue's one active-run slot, so a second trigger is `coalesced` instead of starting a twin.

## 8. The run

`executeRun` in [`src/orchestrator/run.ts`](https://github.com/abdulmunimjemal/quellbot/blob/main/src/orchestrator/run.ts) drives the run through its states. Every transition goes through the store, which checks it against the table in [`src/domain/state-machine.ts`](https://github.com/abdulmunimjemal/quellbot/blob/main/src/domain/state-machine.ts), and every exit goes through one `finish` function.

The runner it calls is a `SandboxFixBackend` ([`src/adapters/runner/fix-backend.ts`](https://github.com/abdulmunimjemal/quellbot/blob/main/src/adapters/runner/fix-backend.ts)). `SandboxFixBackend.execute` first renders the build prompt for the repository's lane with `buildPrompt` ([`src/prompts/build.ts`](https://github.com/abdulmunimjemal/quellbot/blob/main/src/prompts/build.ts)), fencing the issue and the plan. `SandboxRunner.startFix` registers that prompt as the run's task, starts the sandbox in fix mode, and waits for it to exit. The sandbox fetches the prompt from `TASK_URL`, clones, runs the agent, and posts every changed file to `/runner/fix/<id>`, where `parseFixUpload` ([`src/adapters/runner/fix-upload.ts`](https://github.com/abdulmunimjemal/quellbot/blob/main/src/adapters/runner/fix-upload.ts)) refuses anything malformed.

Back in `SandboxFixBackend.execute`, `splitUpload` takes out hard-deny paths, symlinks and submodules before anything is written, and `stageCommit` in [`src/adapters/github/rest-client.ts`](https://github.com/abdulmunimjemal/quellbot/blob/main/src/adapters/github/rest-client.ts) writes the rest as a commit no branch points at, then reads GitHub's own diff of it back.

## 9. The gate, then the branch

```ts [src/orchestrator/run.ts]
run = await store.transitionRun(run.id, 'policy_check', { subPhase: 'verifying' });
const verdict = runPolicyGate(result.changes, policyLimits(input.config));
if (!verdict.pass) {
  await store.bumpCounter('policy_blocks');
  return finish('policy_blocked', /* ... */);
}
```

`runPolicyGate` in [`src/domain/policy.ts`](https://github.com/abdulmunimjemal/quellbot/blob/main/src/domain/policy.ts) is pure: a list of file changes and limits in, a verdict out. If it passes, `isPublishableBranch` confirms the branch is `quellbot/issue-N` and not the default or base branch, `pushBranch` points the branch at the staged commit, and `openPullRequest` opens the pull request with the body from [`src/orchestrator/render.ts`](https://github.com/abdulmunimjemal/quellbot/blob/main/src/orchestrator/render.ts). `finish` edits the progress comment to "Pull request opened".

That is the whole path. A review, a reply or a CI triage follows steps 1 to 6 and then posts its result; [How a run works](/understand/how-a-run-works) has a sequence diagram for each.

## Where to start changing things

| If you want to change | Start in | Covered by |
| --- | --- | --- |
| What the gate allows | `src/domain/policy.ts`, `src/domain/glob.ts` | `test/policy.test.ts`, `test/run-e2e.test.ts` |
| Which event starts what | `src/webhooks/route.ts` | `test/webhook-routing.test.ts` |
| What a review posts | `src/features/review/` | `test/review-feature.test.ts`, `test/review.test.ts`, `test/review-positions.test.ts` |
| What the model is told | `prompts/*.md` | `test/prompts.test.ts`, `test/injection.test.ts` |
| A console page | `src/console/views/` | `test/console-render.test.ts` and the other `console-*` tests |
| A repository setting | `src/config/schema.ts` and the JSON Schema | `test/config.test.ts`, `test/docs-config-reference.test.ts` |
| A server setting | `src/config/settings.ts` | `test/server-env.test.ts`, `test/docs-environment.test.ts` |
| How runners start | `src/adapters/runner/` | `test/runner-protocol.test.ts`, `test/runner-docker.test.ts`, `test/runner-fly.test.ts` |
| The schema | a new file in `src/db/migrations/` | `test/migrate.test.ts`, `test/pg.integration.test.ts` |
| The deployment check | `src/cli/doctor.ts`, and the App's permissions in `src/adapters/github/app-manifest.ts` | `test/doctor.test.ts`, `test/github-app-setup.test.ts` |

`src/domain/` is the safest place to start: pure functions, no I/O, and fast tests.

::: check
You can answer these from the code: which function rejects a forged webhook, where the actor's permission is read, which file decides which runner a repository uses, and which line moves the branch.
:::

::: trouble
**A path in this tour does not exist any more.** The code moved and the tour did not. Please open an issue or a pull request against `docs/contribute/code-tour.md`.
:::
