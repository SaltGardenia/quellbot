# Known limitations

quellbot is useful, not magic. This page is an honest list of what it deliberately does not do, where the current code falls short of the design, and the edges you are most likely to hit, so you can decide where it fits before you rely on it. Every item here is checked against the code as it is today.

## What it will never do

These are design decisions, not gaps. No setting changes them.

- **Merge.** quellbot opens pull requests and reviews them. A person merges.
- **Push to a default branch.** The control plane only ever moves a branch under `quellbot/`, and never the default branch or the run's base branch.
- **Edit CI.** `.github/workflows/**`, `.github/actions/**`, `action.yml` and the other protected paths are refused by the policy gate before anything is written.
- **Run a model on the control plane.** With no runner, model features are off. There is no in-process fallback.
- **Start work from a label, an edited issue, or someone without write access.** Only a slug on a newly opened issue or a `/build` comment, from someone with write, maintain or admin permission, starts a plan or a build.
- **Act as a hosted service.** Each team runs its own instance, for the GitHub accounts it lists in `ALLOWED_OWNERS`.

## Security gaps

The [Security model](/understand/security#known-limitations) has the full detail. In short:

- **Runner egress is not locked down.** A runner can reach any host on the internet. A prompt-injected agent could send out the credential in its environment or the code it cloned. Tracked in [#127](https://github.com/abdulmunimjemal/quellbot/issues/127).
- **A blocked change may leave an unreferenced commit** in the repository until GitHub garbage-collects it, when it was blocked for a reason other than its paths or file types.
- **Automatic reviews need no permission**, so on a public repository anyone opening a pull request spends your budget on a review. Asking for one (`/review`, `/explain`, a mention) takes write access unless the repository sets `review.allowAnyCommenter`.
- **The secret scan and log redaction cover a fixed list of formats.** OpenAI keys are not on it.

## Spend and limits

| What you might expect | What the code does today |
| --- | --- |
| A per-run dollar limit (`DEFAULT_PER_RUN_CAP_CENTS`) stops an expensive build. | Not enforced. Runners do not report a build's cost back, so nothing can stop a build on cost. A build is bounded by `run.timeoutMinutes` (15 by default, 30 at most) and the CLI's 40-turn limit. |
| `MAX_MODEL_CALLS_PER_RUN` caps model calls. | Read and validated, but nothing enforces it on a runner. |
| `DEFAULT_MAX_CONCURRENCY` limits how many runs work at once. | Read and validated, but not enforced. The only limit is one active build per issue. |
| A build's pull request and console row show what it cost. | A build reports `$0.00`. The planning run's cost is recorded (under activity), and so are reviews, replies and CI triage, from the cost the CLI reports. |
| The monthly cap holds every feature. | It does: plans, builds, reviews, CI triage, replies, issue labels and release notes all check it before their model call. |
| The monthly cap always holds. | It is a soft stop, checked before work starts, so work already running can take the month over it. If spend cannot be read, the check lets the work through rather than stopping everything. Set a spend limit with your provider for a hard ceiling. |
| A rejected credential or a rate limit raises an alert. | Runners do not report these back, so those alerts do not fire yet. The run ends as **Errored** or **No confident fix found** with a comment. The monthly cap alert does fire. |

See [Budgets and alerts](/use/budgets).

## `quellbot.yml` keys that are not read yet

Every key in the [reference](/configure/quellbot-yml) is validated, so a typo is caught. Some keys pass validation but nothing in the code reads them; the console decides instead. Keeping them in your file does no harm.

| Key | What decides instead |
| --- | --- |
| `trigger.slugs`, `trigger.slugTriggerEnabled` | **Triggers** in the console, and **Repositories, Configure, Opening slugs** for one repository. |
| `trigger.strictLabelCheck` | Nothing. Labels no longer start work. |
| `issues.autoBuild` | **Triggers, Auto-build**, and **Repositories, Configure** for one repository. |
| `issues.labeling.enabled`, `issues.labeling.instructions` | **Triggers** in the console. No extra guidance reaches the labeller. |
| `run.modelTier` | The model chosen under **Connections, Model lane** or **Repositories, Configure**. |
| `run.strictBranches` | Nothing. A re-run replaces the earlier attempt on `quellbot/issue-N`. |
| `verify.testCommands`, `verify.setupCommands` | The agent on the runner finds and runs your project's tests itself. |
| `comments.verbosity` | Nothing. |

The keys that do take effect are `version`, `run.baseBranch`, `run.timeoutMinutes`, the legacy `run.budgetCents` (validated only), every `paths.*` key, every `review.*` key (including `review.allowAnyCommenter`), and `releaseNotes.enabled`. The [examples](/configure/examples) use only these.

## How config errors surface

- **A file that does not validate** (a wrong type, a value out of range) refuses the build, but the plan has already been posted and the refusal is only in the log: `[build] trigger verdict: refused_config`. Reviews ignore an invalid file and use the defaults.
- **A file that is not valid YAML** is treated as absent: every run uses the defaults, and nothing says so.
- The file is read from the **default branch** for builds and from the pull request's **base branch** for reviews. A change to it on a feature branch does nothing until it is merged.

## Builds

- **Verification is not reported.** The agent runs your tests and a verifier subagent reviews its diff inside the runner, but the results stay there. The pull request says "No automated checks were run in the sandbox"; your own CI on the pull request is the check you can see.
- **A timeout shows as Errored.** A sandbox that runs past `run.timeoutMinutes` is stopped and the run ends **Errored** with "The agent crashed before producing a result", not **Timed out**.
- **A run cannot be cancelled** once it has started. It ends at its time limit.
- **The console cannot show a policy block's rules yet.** The progress comment says how many rules fired, and each rule is recorded with the run, but the console's page for a policy-blocked build fails to render them.
- **The Codex lane still needs a Claude credential to build.** Trigger evaluation checks the Claude credential (the account's, or `MODEL_CREDENTIAL`) on both lanes. An account that connected only Codex gets a plan, then `[build] trigger verdict: refused_credential` and no build. Reviews, replies and CI triage on Codex are not affected.
- **The sandbox image must match the server.** An image from an older release does not know the hand-back protocol, and its builds fail.
- **Size is capped.** A change of more than 40 files or 3000 added plus removed lines is blocked, and so is a binary over 200 KB.

## Reviews

- **Big diffs are reviewed in parts.** Over about 28,000 characters the diff is split by file; at most 12 parts are reviewed, the largest first, and the summary says what was left out.
- **Findings are capped** at 20 per part and 30 in total.
- **Whole-file context is only for small pull requests** (up to 12 changed files and a diff under about 28,000 characters).
- **The linked issue is only the first same-repository issue** the description closes with a keyword such as `Fixes #42`.

## Scale and operations

- **One control-plane machine.** The rate limiter, in-flight tasks, connect codes and the "planning now" guard live in memory, so a deployment runs exactly one server process. Two would not share them.
- **A restart interrupts runs.** Any run still active at boot is marked **Errored** with "interrupted by a restart/deploy". Re-trigger it.
- **CI triage is for GitHub Actions only.** It listens for `workflow_run`; checks posted by other CI systems are not triaged, though their failing names are given to the reviewer.
- **The Docker runner needs a local daemon.** `DOCKER_HOST` may be a unix socket or plain `tcp://`; a remote daemon over TLS is not supported.
- **Two model lanes.** The Claude Code CLI and the OpenAI Codex CLI. Other providers are not supported.

::: check
Before you rely on quellbot for a repository, confirm that:

1. Its issues and pull requests come from people you trust, until egress is locked down.
2. Your model provider has a spend limit set, besides quellbot's monthly cap.
3. Its `quellbot.yml`, if any, uses only the keys that take effect, and validates against the [reference](/configure/quellbot-yml).
:::

::: trouble
**Something here blocks you.** Search the [issues](https://github.com/abdulmunimjemal/quellbot/issues) first; most of these gaps already have one. If yours does not, open a feature request saying what you need and why. See [Support](/help/support).
:::
