# Architecture

quellbot has three parts. A **control plane** receives GitHub's webhooks, keeps state in Postgres, serves the console and is the only thing that writes to GitHub. **Runner machines**, started on Fly.io or Docker for one run each, do the model work with your credential and are destroyed afterwards. **GitHub** is where everything shows up: plans, pull requests, reviews and comments.

This page explains each part, follows one request through the code, maps the source tree, and says why the control plane never runs model work itself. For a single run told step by step, see [How a run works](/understand/how-a-run-works).

## The system at a glance

```mermaid
flowchart TB
  gh["<b>GitHub</b><br/>issues, pull requests, comments, CI runs"]
  team(["<b>Your team</b><br/>in a browser"])

  subgraph cp["Control plane: one Node process"]
    direction LR
    edge["<b>HTTP edge</b><br/>src/http"] --> hooks["<b>Webhook routing</b><br/>src/webhooks"] --> feat["<b>Features</b><br/>src/features"] --> gate["<b>Policy gate</b><br/>src/domain/policy.ts"]
  end

  db[("<b>Postgres</b><br/>runs, settings,<br/>encrypted credentials")]
  rn["<b>Runner</b><br/>one per run, then destroyed<br/>Claude Code or Codex CLI"]
  ai["<b>Model provider</b><br/>Anthropic or OpenAI"]

  gh -- "signed webhooks" --> edge
  team -- "console" --> edge
  feat <--> db
  feat -- "start a sandbox" --> rn
  rn -- "results and files,<br/>as data" --> feat
  rn -- "your credential" --> ai
  gate -- "plans, reviews, branches, PRs<br/>with the installation token" --> gh

  class feat accent
  class gate accent
```

| Part | What it is | What it holds | What it never does |
| --- | --- | --- | --- |
| **Control plane** | One always-on Node process (`src/server/main.ts`) and its Postgres database. | The GitHub App's private key, the webhook secret, `SECRET_KEY`, the database URL, and every connected credential, encrypted at rest. | Run a model or an agent CLI. Merge. Push to a default branch. |
| **Runner** | A throwaway Fly Machine or Docker container started from the sandbox image (`sandbox/Dockerfile`). | For one run only: your model credential and a read-only clone token for one repository. | Push, open a pull request, or reach any repository other than the one it was started for. Reach any host but its model provider, the control plane and, for a build, the allowed registries ([Runner egress](/understand/security#runner-egress)). |
| **GitHub** | Your repositories, and the GitHub App your team created. | The code, and everything quellbot posts. | Nothing changes there except through the control plane's own token, after its checks. |

## The control plane

The control plane is a plain `node:http` server with no web framework. `src/server/main.ts` is the composition root: it reads and checks every setting (`src/config/server-env.ts`); with no GitHub App configured at all it starts in **setup mode**, so the first-boot page can create one, opens the stores and runs the migrations (`src/db/migrate.ts`), wires the features and the routes, and starts listening. Nothing else happens in that file; every piece it wires takes its dependencies as parameters, which is what lets the test suite drive each one with in-memory fakes.

It answers six kinds of request, in this order (`src/http/server.ts` takes the first route that claims a request):

| Route | Path | What it is for |
| --- | --- | --- |
| Console | `/`, `/app/**`, `/auth/**`, `/setup/**` | The server-rendered console your team signs in to, and the first-boot page that creates the GitHub App (`/setup/github-app`). |
| Health | `GET /healthz` | Liveness and deploy smoke check. Answers `503` when Postgres does not reply within two seconds. |
| Webhooks | `POST /webhooks/github` | Every event GitHub sends the App. |
| Runner callbacks | `/runner/task/<id>`, `/runner/result/<id>`, `/runner/fix/<id>`, `/runner/codex-auth/<id>` | A runner fetching its prompt, posting its answer, handing back its files, or returning a rotated ChatGPT sign-in. |
| Connect | `POST /api/connect` | The `quellbot-connect` CLI handing a credential to the server, authorised by a one-time code from the console. |
| Anything else | | A JSON `404`. |

Before routing, every response gets the security headers (`src/http/headers.ts`: a strict Content-Security-Policy, `X-Frame-Options: DENY`, `nosniff`, and HSTS when `PUBLIC_URL` is `https`), and browsers that reach the console on another hostname are redirected to `PUBLIC_URL`. Webhooks, runner callbacks and the health check are never redirected.

### One process, on purpose

A few pieces of state live in the process's memory, not in Postgres: the rate limiter's buckets, the in-flight prompt tasks and their tokens (`src/adapters/runner/task-registry.ts`), the one-time connect codes, and the set of issues being planned right now. That is why a deployment runs **exactly one** control-plane machine. A restart loses in-flight runs, so the first thing the server does at boot, before it accepts a webhook, is mark every run that was still active as `error` and edit its progress comment to say it was interrupted (`src/orchestrator/reconcile.ts`).

## The life of a request

Every webhook takes the same path. The order is the security contract: the signature is checked on the raw body before anything parses it, and a replayed delivery stops before any side effect.

```mermaid
flowchart TB
  in["POST /webhooks/github"] --> rate{"Rate limit<br/>300 burst, 10/s per IP"}
  rate -- over --> r429["429"]
  rate -- ok --> sig{"HMAC signature<br/>and delivery id valid?"}
  sig -- no --> r401["401 bad_signature<br/>counter webhook_bad_signature"]
  sig -- yes --> dup{"Delivery id<br/>seen before?"}
  dup -- yes --> rdup["202 duplicate_delivery"]
  dup -- no --> owner{"Owner served?<br/>ALLOWED_OWNERS"}
  owner -- no --> rign["202 ignored_owner<br/>and a warning in the log"]
  owner -- yes --> route["routeWebhook:<br/>decide what work, if any"]
  route --> r202["202 with a status"]
  route --> work["Start each piece of work<br/>in the background"]
  work --> pre["Preamble: repository, installation,<br/>account, feature switch, repo enabled"]
  pre --> engine["Resolve lane, credential, model,<br/>conventions and runner"]
  engine -- "no runner or credential" --> off["Feature off for this account<br/>logged, nothing runs"]
  engine --> run["Prompt run or fix run<br/>on a runner"]
  run --> post["Control plane checks the result<br/>and posts to GitHub"]

  class route accent
  class post accent
```

1. **Verify.** `src/webhooks/verify.ts` checks `X-Hub-Signature-256` with a constant-time HMAC comparison against `GITHUB_WEBHOOK_SECRET`, and requires an `X-GitHub-Delivery` id. A failure answers `401` and bumps a counter; nothing else runs.
2. **Deduplicate.** The delivery id is claimed in Postgres (`trigger_deliveries`). A redelivery of the same id answers `202 duplicate_delivery` and starts nothing.
3. **Check the owner.** A delivery for an installation whose owner the instance does not serve is answered, logged, and dropped (`src/server/access.ts`).
4. **Route.** `routeWebhook` in `src/webhooks/route.ts` is a pure function: it reads the event and payload and returns the `202` body plus a list of work. It starts nothing itself.
5. **Answer.** GitHub gets its `202` straight away. The work runs after the response is sent, so a slow model call never makes GitHub retry a delivery.
6. **Work.** `src/features/index.ts` hands each piece of work to its feature. Every feature opens with the same preamble (`src/features/shared/preamble.ts`) and, for model work, resolves its engine (`src/features/shared/engine.ts`). With no runner or no credential the feature is off for that account and the log says why.

### What each event starts

`routeWebhook` checks events in this order and stops at the first match:

| Event | Condition | Work |
| --- | --- | --- |
| `pull_request` | Any action | Record what became of a quellbot pull request (merged, closed, reopened). |
| `pull_request` | `opened`, `reopened`, `ready_for_review`, not a draft | [PR review](/use/pr-review). |
| `pull_request` | `synchronize` | A re-review of the new commits. |
| `release` | `published`, not a draft | [Release notes](/use/release-notes) as a commit comment on the tag. |
| `pull_request_review_comment` | `created`, mentions the bot | An inline [reply](/use/replies) in that thread. |
| `issue_comment` on a PR | Starts with `/review` or `/explain`, not from a bot | A review, or a walkthrough, if the commenter has write access (or the repository sets `review.allowAnyCommenter`). |
| `issue_comment` on a PR | Mentions the bot | A reply in the conversation, with the same permission rule. |
| `workflow_run` | `completed` with conclusion `failure` | [CI triage](/use/ci-triage). |
| `issues` | `opened` | [Issue labels](/use/issue-labels), and a [plan and build](/use/plan-and-build) when the title or a body line starts with a slug. |
| `issue_comment` on an issue | Starts with `/build` | A plan if there is none, then a build. |

Anything else is answered `202 ignored`.

## The source tree

```mermaid
flowchart TB
  server["src/server<br/>composition root"]
  http["src/http<br/>server, routes"]
  webhooks["src/webhooks<br/>verify, route"]
  features["src/features<br/>build, review, reply,<br/>ci-triage, release-notes,<br/>issue-labels, shared"]
  orch["src/orchestrator<br/>trigger, run lifecycle"]
  console["src/console<br/>server-rendered UI"]
  prompts["src/prompts<br/>render, fence"]
  lanes["src/lanes<br/>claude, codex,<br/>model catalog"]
  domain["src/domain<br/>pure logic: policy gate,<br/>state machine, globs"]
  ports["src/ports<br/>interfaces"]
  adapters["src/adapters<br/>GitHub, Postgres, memory,<br/>runners, mail, providers"]
  db["src/db<br/>numbered migrations"]

  server --> http
  server --> adapters
  http --> webhooks
  http --> console
  webhooks --> features
  features --> orch
  features --> prompts
  features --> lanes
  features --> ports
  orch --> domain
  orch --> ports
  adapters -. implements .-> ports
  adapters --> db

  class ports accent
  class domain accent
```

Arrows point from the code that calls to the code it depends on. Features and the orchestrator depend on **ports** (interfaces), never on an adapter, so the same feature runs against Postgres or memory, a real GitHub or a fake, Fly or Docker or a scripted runner. **Domain** code is pure: no I/O, no clock, no network.

| Directory | What lives there | Start reading at |
| --- | --- | --- |
| `src/server/` | The composition root, the console wiring, who the instance serves (`access.ts`), persistence, small in-memory token stores. | `main.ts` |
| `src/http/` | The `node:http` server, its route table, security headers, rate limits, and `routes/` for webhooks, runner callbacks, connect, health and the console. | `server.ts`, `routes/github-webhook.ts` |
| `src/webhooks/` | Signature verification, the payload type, and every routing decision. | `route.ts` |
| `src/features/build/` | Plan, then build: permission check, the planning run, the plan comment, then the fix run. | `index.ts` |
| `src/features/review/` | Pull request review: context, the model call, placing findings on diff lines, verdicts, re-reviews. | `index.ts`, `positions.ts` |
| `src/features/reply/` | Answers to mentions and `/explain`, in the conversation or in a review thread. | `index.ts` |
| `src/features/ci-triage/` | Explains a failed Actions run on its pull request, or on the commit. | `index.ts` |
| `src/features/release-notes/` | Drafts notes for a published release as a commit comment. | `index.ts` |
| `src/features/issue-labels/` | Adds labels from a fixed taxonomy to a new issue. | `labels.ts` |
| `src/features/shared/` | What every feature shares: the webhook preamble, engine resolution, comment chrome, the budget gate, alerts, activity, model-JSON repair. | `preamble.ts`, `engine.ts` |
| `src/orchestrator/` | Trigger evaluation, the fix run lifecycle, progress and pull request rendering, boot-time reconciliation. | `trigger.ts`, `run.ts` |
| `src/domain/` | Pure logic: the policy gate, globs, slugs, the run state machine, the run feed. | `policy.ts`, `state-machine.ts` |
| `src/ports/` | The interfaces: stores, GitHub (`RepoGitHub`, `InstallationClients`), runners (`Runners`, `EngineRun`, `SandboxBackend`), mail. | `index.ts` |
| `src/adapters/` | The implementations: `github/` (REST client, App JWT), `postgres/` and `memory/` stores, `runner/` (protocol, Fly, Docker, selection), `mail/`, `providers/` (model lists, credential checks, Codex token refresh). | `runner/sandbox-runner.ts` |
| `src/console/` | The console: route table, handlers, one view per page, layout, components, and the stylesheet and script as served files. | `router.ts` |
| `src/lanes/` | The two lanes and the model catalog, the one place model ids are named. | `model-catalog.ts` |
| `src/prompts/` | Renders the Markdown prompts in `prompts/` and fences untrusted text. | `index.ts`, `fence.ts` |
| `src/tenant/` | Installation accounts and their settings, stored credentials, the Codex token refresh. | `store.ts` |
| `src/config/` | The `quellbot.yml` schema, deployment caps, and every environment variable (`settings.ts`). | `schema.ts`, `settings.ts` |
| `src/db/` | The migration runner and `migrations/0001_initial.sql` onwards. | `migrate.ts` |
| `src/shared/` | Small utilities with no knowledge of the rest: crypto, redaction, the logger, errors, cost math. | `log.ts` |
| `prompts/` | Every prompt as a Markdown file, with shared partials. | `README.md` |
| `sandbox/` | The runner image and its entrypoint: what actually runs on a runner. | `entrypoint.sh` |

The [code tour](/contribute/code-tour) walks one webhook through these files line by line.

## Runners

A runner is where agent work happens. For every run the control plane starts a fresh sandbox from the sandbox image, and the sandbox is removed when the run ends. `RUNNER_BACKEND` picks where sandboxes start; every backend speaks the same protocol (`src/adapters/runner/sandbox-runner.ts`), so the only thing that differs between them is how a sandbox is started, watched and removed.

| Backend | `RUNNER_BACKEND` | How a sandbox starts |
| --- | --- | --- |
| Fly.io (recommended) | `fly-machines` (default) | An `auto_destroy` Fly Machine with restarts off, one shared CPU and 1 GB, created through the Machines API in the Fly app you connect. See [Deploy on Fly.io](/deploy/fly). |
| Docker | `docker` | A throwaway container on the server's own Docker host, created through the Docker Engine API: `AutoRemove`, all capabilities dropped, `no-new-privileges`, no host mounts, CPU, memory and process limits. Weaker isolation than a Fly Machine; see [the Docker runner](/deploy/docker#the-docker-runner). |

Which runner a repository uses is decided in one place, `src/adapters/runner/select.ts`: the repository's own Fly connection, then the account's, then the deployment's (`FLY_API_TOKEN`, `FLY_SANDBOX_APP`, `SANDBOX_IMAGE_DIGEST`). With the Docker backend every account uses the host's Docker. When nothing resolves, `offReason` says why, and the feature is off.

The protocol has two kinds of run. Both fetch their task from the control plane over `TASK_URL`, so the sandbox script holds no prompt text and no untrusted text ever travels in a sandbox's environment.

**A prompt run** (plan, review, reply, CI triage, release notes, issue labels) registers its prompt under a random id and a short-lived token, then starts a sandbox whose environment holds the model credential and two URLs. The sandbox fetches its prompt from `TASK_URL`, runs the CLI, and posts the answer to `RESULT_URL`. Both URLs carry the token, which is checked in constant time and stops working when the run settles or times out. The prompt itself never carries a credential. A planning run also gets a clone token so the agent can read the code; every other prompt run works in an empty directory with every tool denied.

```mermaid
sequenceDiagram
  participant CP as Control plane
  participant B as Fly or Docker
  participant S as Sandbox
  CP->>CP: register the task (id + token)
  CP->>B: start a sandbox (image, env, limits)
  B->>S: create and start
  S->>CP: GET TASK_URL
  CP-->>S: the prompt (for a build, the build prompt<br/>with the issue and plan fenced inside)
  S->>S: run the CLI with your credential
  S->>CP: POST RESULT_URL (text and cost, or changed files)
  CP->>B: remove the sandbox
```

While a prompt run waits, the control plane polls its sandbox every four seconds. A sandbox that exits, or that the backend cannot find twice in a row, ends the run at once instead of holding it until the timeout.

**A fix run** (a build) registers its task the same way. The task is the build prompt, which the control plane renders from `prompts/build.md` for the repository's lane (`buildPrompt` in `src/prompts/build.ts`), with the issue and the plan fenced as data and a maintainer's `/build` guidance as the one instruction. The sandbox starts with the model credential, a clone token, `TASK_URL` and `RESULT_URL`; it fetches the build prompt, clones the repository, runs the agent, and posts the files it changed to `RESULT_URL`. It pushes nothing. The control plane writes those files as a commit that no branch points at, reads that commit's diff back from GitHub, and runs the policy gate on it. Only if the gate passes does it point `quellbot/issue-N` at the commit and open the pull request. [How a run works](/understand/how-a-run-works#the-build) shows this in detail.

The clone token is minted for the one repository the run is about, with `contents: read` and nothing else, and expires within the hour (`cloneTokenScope` in `src/adapters/github/installation-client.ts`). Every write to GitHub is made by the control plane with its own installation token, which never leaves it.

Every sandbox is held to its run's limits by the sandbox itself: `TIME_LIMIT_S` in its environment is a wall clock that every step runs under, and the task carries the CLI's turn limit and, on an Anthropic API key, its spend limit (see [Budgets and alerts](/use/budgets#limits-on-a-single-run)). Whatever happens, the sandbox reports back what the run cost, its token usage, and why it stopped early if it did: the provider rejected or rate-limited the credential, or the run reached a limit. The control plane adds the cost to the run, ends a stopped build for the reason it reported, and raises the matching alert.

A sandbox reaches the control plane at `RUNNER_CALLBACK_URL`, or at `PUBLIC_URL` when that is unset. A Fly Machine calls back over the internet, so the URL must be `https`; a Docker container may also use plain `http` to an address on the same host, such as the server's compose service name, `host.docker.internal` or a private address. Run a sandbox image from the same quellbot release as the server, since the two share this protocol: an older image expects the issue in its environment or tries to push, and its builds fail.

A Codex run on a ChatGPT sign-in may rotate its refresh token inside the sandbox, so it also gets a one-use `CODEX_WRITEBACK_URL` to return the rotated sign-in to. Without it the stored token would be spent and the next run would fail.

## What Postgres holds

All state is in one Postgres database (16 or newer), created by numbered migrations in `src/db/migrations/`:

| Tables | What they record |
| --- | --- |
| `trigger_deliveries` | Every webhook delivery id ever claimed, so a replay starts nothing. |
| `trigger_events`, `runs`, `run_events` | Every trigger and its verdict, every build run with its state, cost and pull request, and what happened during it. |
| `activity` | Reviews, CI triage, replies, labels and release notes, with their model and cost. |
| `accounts`, `installations_map`, `account_triggers`, `repo_settings` | Installation accounts, their settings, and per-repository overrides. |
| `account_credentials`, `account_codex_credentials`, `account_fly` | Connected model and runner credentials, encrypted with AES-256-GCM under `SECRET_KEY`. |
| `alerts`, `counters`, `repo_names` | Console alerts, operator counters, and repository names for links. |

See [Database](/deploy/database) and [Backups](/deploy/backups) for running it.

## Why the control plane runs no model work

It would be simpler to run the agent inside the server. quellbot never does, and there is no fallback that does it when a runner is missing:

- **Blast radius.** The control plane holds the App's private key, the webhook secret, `SECRET_KEY` and every account's encrypted credentials. An agent reading hostile text must never share a process, a filesystem or an environment with those.
- **One run, one machine.** A runner exists for one run and is destroyed after it, so nothing one run does can be seen by the next, or by another repository.
- **Your compute, your bill.** Runs happen on infrastructure you chose, with the credential you connected.

If no runner resolves for an account, the feature is off for that account and the server log says so with a `features off: ... reason=...` line. See [Security model](/understand/security) for the full set of rules and where each is enforced.

::: check
- `curl https://<your-server>/healthz` answers `200` with `"db": true`.
- The boot log names the runner (`runner: fly-machines` or `runner: docker`) and the accounts being served (`serving accounts: @acme`).
- Opening a pull request in an enabled repository starts a sandbox: a `[runner] creating machine for prompt task ...` (Fly) or `[runner] creating container quellbot-run-... for prompt task ...` (Docker) line, then a review comment.
:::

::: trouble
**`/healthz` answers 503.** The server cannot reach Postgres within two seconds. Check `DATABASE_URL` and that the database is up. See [Troubleshooting](/help/troubleshooting#the-server-will-not-start).

**The log says `features off: ... reason=no Fly runner connected`.** No runner resolved for that account. Connect one under **Connections** or set the deployment's Fly variables.

**The log says `Fly Machines cannot call back to http://... (it must be https)`.** `PUBLIC_URL` (or `RUNNER_CALLBACK_URL`) is not `https`. A Fly Machine cannot hand back its result over plain http.
:::
