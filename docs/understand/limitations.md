# Known limitations

quellbot is useful, not magic. This page is an honest list of what it deliberately does not do, where the current code falls short of the design, and the edges you are most likely to hit, so you can decide where it fits before you rely on it. Every item here is checked against the code as it is today.

## What it will never do

These are design decisions, not gaps. No setting changes them.

- **Merge.** quellbot opens pull requests and reviews them. A person merges.
- **Push to a default branch.** The control plane only ever moves a branch under `quellbot/`, and never the default branch or the run's base branch.
- **Edit CI.** `.github/workflows/**`, `.github/actions/**`, `action.yml` and the other protected paths are refused by the policy gate before anything is written.
- **Run a model on the control plane.** With no runner, model features are off. There is no in-process fallback.
- **Start work from a label, an edited issue, or someone without write access.** Only a slug on a newly opened issue or a `/build` comment, from someone with write, maintain or admin permission, starts a plan or a build.

## Security gaps

The [Security model](/understand/security#known-limitations) has the full detail. In short:

- **Egress is filtered by host name, so an allowed host can still carry data out.** A runner reaches only its model provider, the server's callback URL, `github.com` while it clones, and for builds the package registries you allow (see [Runner egress](/understand/security#runner-egress)). But a prompt-injected agent handed an attacker's own API key or registry token could send the code it cloned to that attacker's account at the model provider, or publish it to an allowed registry. `SANDBOX_EGRESS_REGISTRIES=none` closes the registries.
- **Builds cannot fetch from anywhere else.** A test that downloads from a host that is not on the list (a git dependency on GitHub, a CDN, an API) fails inside the sandbox, and so does a setup command that needs one. Add the host to `SANDBOX_EGRESS_REGISTRIES` if you trust it; the sandbox log names every host it refused.
- **A blocked change may leave an unreferenced commit** in the repository until GitHub garbage-collects it, when it was blocked for a reason other than its paths or file types.
- **Automatic reviews need no permission**, so on a public repository anyone opening a pull request spends your budget on a review. Asking for one (`/review`, `/explain`, a mention) takes write access unless the repository sets `review.allowAnyCommenter`.
- **The secret scan and log redaction cover a fixed list of formats.** Anthropic, OpenAI, GitHub, AWS and Google keys and private key blocks are on it; a format that is not is neither refused nor redacted.

## Spend and limits

| What you might expect | What the code does today |
| --- | --- |
| A per-run dollar limit (`DEFAULT_PER_RUN_CAP_CENTS`) stops an expensive build. | Only on the Claude lane with an Anthropic API key: the Claude Code CLI stops the run once it has spent the limit. It checks between model calls, so a run can go over by its last call. A subscription run has no dollar limit (it is a flat price), and the Codex CLI has no spend setting, so a Codex run on an OpenAI key is bounded by `run.timeoutMinutes` alone. |
| `MAX_MODEL_CALLS_PER_RUN` caps model calls. | It is a build's turn limit (40 by default), which the Claude Code CLI stops at; plans take at most 40 turns and other runs at most 12. The Codex CLI has no turn setting, so it does not apply there. |
| `DEFAULT_MAX_CONCURRENCY` limits how many runs work at once. | Read and validated, but not enforced. The only limit is one active build per issue. |
| A build's pull request and console row show what it cost. | They do on the Claude lane: the runner reports the cost the CLI computed, and it counts toward the monthly cap. The Codex CLI reports tokens but no dollar cost, so a Codex run shows `$0.00`. A run cut off by its time limit reports no cost. |
| The monthly cap holds every feature. | It does: plans, builds, reviews, CI triage, replies, issue labels and release notes all check it before their model call. |
| A per-run limit holds even against a prompt-injected agent. | Not fully. The agent holds the credential, so injected instructions could call the model outside the CLI's turn and spend limits. The wall clock still ends the sandbox; the same root cause as the egress gap above. |
| The monthly cap always holds. | It is a soft stop, checked before work starts, so work already running can take the month over it. If spend cannot be read, the check lets the work through rather than stopping everything. Set a spend limit with your provider for a hard ceiling. |
| A rejected credential or a rate limit raises an alert. | It does, for every kind of run, because the runner reports both back. A rejected credential can take about three minutes to show, while the CLI retries first. |

See [Budgets and alerts](/use/budgets).

## Retired `quellbot.yml` keys

Every key in the [reference](/configure/quellbot-yml) is validated, so a typo is caught. Keys marked **deprecated** in the reference are retired: they are ignored, and a build logs a warning that names each one. Remove them from your file; they will become an error in a future release.

Every other key takes effect. Where the file and the console can both make a choice, the file wins for its repository: see [The file and the console](/configure/quellbot-yml#the-file-and-the-console). The [examples](/configure/examples) use only keys that take effect.

## How config errors surface

- **A file that does not validate** (a wrong type, a value out of range, or text that is not valid YAML) refuses the build before anything is planned, with a comment on the issue that names the first problem. **Reviews** ignore an invalid file and use the defaults, and say nothing about it.
- The file is read from the **default branch** for builds and issue labels, and from the pull request's **base branch** for reviews. Issue labels, like reviews, ignore an invalid file and fall back to the console's switch. A change to it on a feature branch does nothing until it is merged.

## Builds

- **Verification is reported only for the commands you name.** With [`verify.testCommands`](/configure/quellbot-yml#verify-testcommands) set, the runner runs them again after the agent and the pull request says whether each passed. Without it, the agent still runs your tests and a verifier subagent reviews its diff, but those results stay in the runner and the pull request says "No automated checks were run in the sandbox". Either way the commands run on the agent's own change, which may have edited the tests too, so read the diff; your CI on the pull request is the independent check.
- **Only exit statuses come back.** The pull request shows each command's exit status, not its output: the output could carry anything the agent wrote, past the policy gate. The last 8 KB of each command's output is in the runner's log.
- **A timeout shows as Errored.** A sandbox that runs past `run.timeoutMinutes` is stopped and the run ends **Errored** with "The agent crashed before producing a result", not **Timed out**.
- **A run cannot be cancelled** once it has started. It ends at its time limit.
- **The sandbox image must match the server.** An image from an older release does not know the hand-back protocol, and its builds fail.
- **Size is capped.** A change of more than 40 files or 3000 added plus removed lines is blocked, and so is a binary over 200 KB.

## Reviews

- **Big diffs are reviewed in parts.** Over about 28,000 characters the diff is split by file; at most 12 parts are reviewed, the largest first, and the summary says what was left out.
- **Findings are capped** at 20 per part and 30 in total.
- **Whole-file context is only for small pull requests** (up to 12 changed files and a diff under about 28,000 characters).
- **The linked issue is only the first same-repository issue** the description closes with a keyword such as `Fixes #42`.

## Scale and operations

- **An instance is not safe to open to strangers.** It serves the accounts in `ALLOWED_OWNERS`, and there is no setting for "anyone". Settings and runs are kept apart per account, but an account with no model credential or Fly runner of its own uses the server's, and the Docker runner is always the server's own host. A subscription credential is never held by the monthly cap. Only list accounts you trust.
- **No roles in the console.** Every member of a served organisation can change all of that organisation's settings. See [Manage your team](/deploy/team).
- **One control-plane machine.** The rate limiter, in-flight tasks, connect codes and the "planning now" guard live in memory, so a deployment runs exactly one server process. Two would not share them.
- **A restart interrupts runs.** Any run still active at boot is marked **Errored** with "interrupted by a restart/deploy". Re-trigger it.
- **CI triage is for GitHub Actions only.** It listens for `workflow_run`; checks posted by other CI systems are not triaged, though their failing names are given to the reviewer.
- **The Docker runner needs a local daemon.** `DOCKER_HOST` may be a unix socket or plain `tcp://`; a remote daemon over TLS is not supported.
- **Two model lanes.** The Claude Code CLI and the OpenAI Codex CLI. Other providers are not supported.

::: check
Before you rely on quellbot for a repository, confirm that:

1. Its issues and pull requests come from people you trust, since an injected agent can still reach the hosts a run is allowed.
2. Your model provider has a spend limit set, besides quellbot's monthly cap.
3. Its `quellbot.yml`, if any, uses only the keys that take effect, and validates against the [reference](/configure/quellbot-yml).
:::

::: trouble
**Something here blocks you.** Search the [issues](https://github.com/abdulmunimjemal/quellbot/issues) first; many of these gaps already have one, and the [roadmap](https://github.com/abdulmunimjemal/quellbot/blob/main/ROADMAP.md) lists the ones we want to fix first. If yours does not, open a feature request saying what you need and why. See [Support](/help/support).
:::
