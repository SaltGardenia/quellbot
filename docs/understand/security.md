# Security model

quellbot runs an AI agent against your code, so its safety rests on rules that code enforces, not on the model behaving well. This page sets out what quellbot protects, who it protects it from, where the trust boundaries are, the nine invariants with the file that enforces each one, and, plainly, where the code falls short today.

To report a vulnerability, use GitHub's private [Report a vulnerability](https://github.com/abdulmunimjemal/quellbot/security/advisories/new) form. The full policy is in [SECURITY.md](https://github.com/abdulmunimjemal/quellbot/blob/main/SECURITY.md).

## What is worth protecting

| Asset | Where it lives | Why it matters |
| --- | --- | --- |
| The GitHub App's private key | Control plane environment (`GITHUB_APP_PRIVATE_KEY`) | Mints tokens for every repository the App is installed on. |
| The webhook secret | Control plane environment (`GITHUB_WEBHOOK_SECRET`) | Anyone holding it can forge events. |
| `SECRET_KEY` and the database URL | Control plane environment | Together they decrypt every stored credential. |
| Model credentials (API keys, subscription tokens) | Postgres, AES-256-GCM encrypted; a runner's environment for one run | They spend your money, or your subscription's allowance. |
| Runner tokens (a Fly token) | Postgres, encrypted | They start machines on your account. |
| Your repositories | GitHub | Code integrity: nothing should land without a person approving it. |
| Your budget | The monthly cap, your provider's spend limit | A flood of work should not become a flood of spend. |

## Who quellbot defends against

| Who | What they can do | What stops them |
| --- | --- | --- |
| **A stranger on the internet** | Send requests to your server. | Every webhook is signature-checked first; console pages need a GitHub sign-in by a member of a served account; runner callbacks need an unguessable per-run token; all of it is rate limited. |
| **Someone who can open issues or pull requests** (any GitHub user, on a public repository) | Write text quellbot will read: issue bodies, PR descriptions, diffs, comments, a `quellbot.yml` or `AGENTS.md` on their branch. | They cannot start a plan or a build, or ask for a review or an answer: those need write access (a repository can open answers to anyone with `review.allowAnyCommenter`, read from its default branch only). Their text is fenced as data in every prompt. A change the agent makes still has to pass the policy gate before it reaches a branch, and a person merges. |
| **A prompt-injected agent** | Whatever the CLI can do inside the runner: read the cloned repository and its own environment, run commands. | Egress is deny-by-default: it can reach its model provider, the server's callbacks and, in a build, the package registries, and nothing else (see [Runner egress](#runner-egress)). It holds no token that can write to GitHub, its clone token covers one repository read-only, its files go through the gate, and the machine is destroyed after the run. |
| **A forged or replayed delivery** | Send a webhook that looks like GitHub. | The HMAC check fails, or the delivery id has been claimed before. |
| **A teammate with write access** | Start runs, change settings. | They are trusted: write access is the line. quellbot still never merges or touches workflows on their behalf. |

## Trust boundaries

```mermaid
flowchart LR
  subgraph untrusted["Untrusted: text anyone may write"]
    issue["Issues, PRs, diffs,<br/>comments, CI logs"]
    repo["Repository files on a PR branch:<br/>quellbot.yml, AGENTS.md"]
  end

  subgraph trusted["Trusted: the control plane"]
    verify["Signature check<br/>and replay guard"]
    perms["Write-permission check"]
    gate["Policy gate"]
    secrets[("App key, SECRET_KEY,<br/>encrypted credentials")]
    writer["The only GitHub writer<br/>(installation token)"]
  end

  subgraph sandbox["Contained: a runner, one run"]
    agent["Agent CLI<br/>your credential,<br/>read-only clone token"]
  end

  model["Model provider"]
  gh["GitHub repository"]

  issue -- "webhook" --> verify
  repo -- "read via API" --> perms
  verify --> perms
  perms -- "fenced prompt, token" --> agent
  agent -- "results and files<br/>are data" --> gate
  agent -- "credential" --> model
  gate --> writer
  writer -- "branch, PR, comments" --> gh
  secrets -.- writer

  class gate accent
  class writer accent
```

Three boundaries carry the weight:

1. **GitHub to the control plane.** Nothing from GitHub is trusted. A delivery is verified before it is parsed; an actor's permission is read from GitHub, never from the payload; every piece of text is fenced before a model sees it.
2. **The control plane to the runner.** The runner gets only what one run needs: your model credential, a read-only clone token for one repository, and URLs carrying a per-run token. It never sees the App key, `SECRET_KEY`, the database or the control plane's installation token.
3. **The runner back to the control plane.** Everything a runner returns is untrusted data: a prompt answer is parsed and checked, handed-back files are validated, staged as an unreferenced commit and gated, and a reported cost is clamped to between $0 and $100.

## Runner egress

Every runner is deny-by-default on the network. That is the default (`SANDBOX_EGRESS=locked`), on Fly and on Docker alike, and the sandbox image enforces it at boot, before anything untrusted runs:

1. **A firewall.** `sandbox/init.sh` starts as root and installs an nftables ruleset (in `sandbox/egress-proxy.ts`): only the egress proxy's own user may open a connection off the machine. Every other process, the agent and anything it starts included, can reach `127.0.0.1` and `::1` and nothing else. No DNS lookups (Docker's embedded resolver at `127.0.0.11` included), no direct connections, IPv4 or IPv6. A blocked connection is refused at once rather than left to time out.
2. **An allowlisting proxy.** The proxy listens on `127.0.0.1:3128`, and the agent's tools find it through `HTTPS_PROXY`. For https it reads the host name from the `CONNECT` request and lets the tunnel through only to a host and port on the run's allowlist; it never sees inside the encrypted traffic. Plain http is forwarded only to an allowed host, which in practice is a Docker runner's callback to a server on the same host. Matching is by name, so a provider whose addresses change behind a CDN keeps working, and naming an allowed host's address does not count as the host.
3. **GitHub, only to clone.** For a build or a plan, `init.sh` clones the repository as the unprivileged `runner` user while `github.com` is on the list, then closes it. The agent never gets to `github.com` or the GitHub API, so it cannot push the code to another repository with a token someone put in an issue.
4. **Setup, with the registries alone.** For a build whose repository names [`verify.setupCommands`](/configure/quellbot-yml#verify-setupcommands), `init.sh` runs them next, as the `runner` user, with an environment that holds no credential, clone token or callback URL. While they run the proxy lets connections through only to the registries in `SANDBOX_EGRESS_REGISTRIES`, not to the model provider or the callback URL, and once they finish every process they left running is killed, before the agent starts with the credential. The marker that switches the proxy into this phase is a file only root can write.
5. **No way back.** `init.sh` then switches to the `runner` user with every capability dropped (the bounding set too) and no-new-privileges set, and runs the agent. It cannot change the firewall, stop or replace the proxy, or become root again.

What each run may reach:

| Destination | Build | Plan | Review, CI triage, reply, labels |
| --- | --- | --- | --- |
| The model provider of the run's lane | yes | yes | yes |
| The server's callback URL (`RUNNER_CALLBACK_URL`, else `PUBLIC_URL`), on its own port | yes | yes | yes |
| `github.com:443` | while cloning, before the agent starts | while cloning, before the agent starts | no |
| The package registries in `SANDBOX_EGRESS_REGISTRIES` | yes, and nothing else while the setup commands run | no | no |
| Anything else, DNS included | refused | refused | refused |

The model provider hosts are the ones the pinned CLIs were observed to contact through the proxy:

| Lane and credential | Hosts |
| --- | --- |
| Claude Code, with an Anthropic API key or a subscription token | `api.anthropic.com` |
| Codex, with an OpenAI API key | `api.openai.com` |
| Codex, with a ChatGPT sign-in | `chatgpt.com`, `auth.openai.com` (its token refresh) |

`SANDBOX_EGRESS_REGISTRIES` takes these names, each one its ecosystem's default hosts, plus any host names you add (`registry.example.com`, `*.example.com`, `host:port`). The default is `npm,pypi,crates,go`; `none` lets a build reach no registry at all.

| Name | Hosts |
| --- | --- |
| `npm` | `registry.npmjs.org`, `registry.yarnpkg.com` |
| `pypi` | `pypi.org`, `files.pythonhosted.org` |
| `crates` | `crates.io`, `index.crates.io`, `static.crates.io` |
| `go` | `proxy.golang.org`, `sum.golang.org` |

**It fails closed.** A sandbox refuses to run if the firewall cannot be installed, if a direct connection from the `runner` user still gets out after it is, if the proxy does not start, or if the server sent no allowlist. And the server hands out a task only to a sandbox that reports it locked egress down (the `X-Quellbot-Egress: locked` header on the task fetch): a sandbox image from before the lockdown never receives the prompt, so it never runs the agent with the network open. The run fails, and the server log says to update the sandbox image.

**What a blocked tool sees.** A `403 Forbidden` from the proxy, or a refused connection. The sandbox log records each refusal by host and port, never by path, which can carry a token, so a missing registry is easy to spot.

**The escape hatch.** `SANDBOX_EGRESS=open` turns the firewall and the proxy off, for debugging. The server logs a warning at boot, every sandbox logs one too, and the agent still runs as `runner` with no privileges. Never leave it on for repositories strangers can write to.

What the lockdown does not stop is covered under [Known limitations](#known-limitations).

## The nine invariants

These are release gates: a change that weakens one is not merged. Each row names where the rule is enforced and a test that covers it.

| # | Invariant | Enforced in | Covered by |
| --- | --- | --- | --- |
| 1 | Webhook handlers verify the signature before any side effect or GitHub call. | `src/http/routes/github-webhook.ts` calls `verifyWebhook` (`src/webhooks/verify.ts`) on the raw body before the delivery is claimed or parsed; the comparison is constant time (`src/shared/crypto.ts`). | `test/webhook.test.ts`, `test/http-server.test.ts` ("a forged webhook is refused before anything is started or claimed") |
| 2 | Only an actor with write, maintain or admin permission can trigger a run. | `src/features/build/index.ts` checks before planning, failing closed; `src/orchestrator/trigger.ts` checks again before the build; `canTrigger` in `src/domain/types.ts`. Asking for a review or an answer goes through `mayAsk` in `src/features/shared/repo-config.ts`, which only `review.allowAnyCommenter` on the default branch can widen. | `test/trigger.test.ts`, `test/build-feature.test.ts` ("someone without write access starts nothing, not even a plan") |
| 3 | A runner carries only the user's own credential, on the user's own infrastructure, plus a short-lived read-only clone token for one repository, with deny-by-default egress. | `cloneTokenScope` in `src/adapters/github/installation-client.ts` (`contents: read`, one repository); `src/adapters/runner/sandbox-runner.ts` sets run inputs after any per-repository env so they cannot be replaced. Egress: the allowlist in `src/adapters/runner/egress.ts`, enforced by `sandbox/init.sh` and `sandbox/egress-proxy.ts`; `src/http/routes/runner-callbacks.ts` hands no task to a sandbox that did not lock it. | `test/fix-handback.test.ts`, `test/runner-protocol.test.ts` ("a repository env var cannot replace a run input"), `test/egress-proxy.test.ts`, `test/egress.test.ts`, `test/sandbox-commands.test.ts` ("a command never sees the run's credential") |
| 4 | All pushes go through the policy gate; hard-deny paths are not configurable. A runner never holds a token that can write. | `runPolicyGate` and `HARD_DENY` in `src/domain/policy.ts`; `splitUpload` in `src/adapters/runner/fix-upload.ts` refuses hard-deny paths, symlinks and submodules before anything is written; `src/orchestrator/run.ts` moves the branch only after the gate passes. | `test/policy.test.ts`, `test/run-e2e.test.ts`, `test/runner-protocol.test.ts` |
| 5 | The per-run bound is a hard stop; the monthly cap is a soft stop that holds new work of every kind. | Per run: `src/adapters/runner/sandbox-runner.ts` gives every sandbox a wall clock (`TIME_LIMIT_S`) and puts the turn limit and, on an Anthropic API key, the spend limit in its task; `sandbox/entrypoint.sh` runs every step under that wall clock and passes the limits to the CLI (`--max-turns`, `--max-budget-usd`), then reports the cost and why the run stopped; `src/orchestrator/run.ts` records the cost and ends a stopped build for that reason (`PROBLEM_ENDINGS`). Monthly: `src/features/shared/budget.ts`, checked before every model call: plan, build, review, CI triage, reply, labels and release notes. | `test/sandbox-limits.test.ts`, `test/runner-protocol.test.ts` ("every run carries its limits"), `test/run-e2e.test.ts`, `test/trigger.test.ts`, `test/build-feature.test.ts`, `test/reply-feature.test.ts`, `test/release-notes-feature.test.ts` |
| 6 | Never push to a default branch, never merge, never edit `.github/workflows/**`. | `isPublishableBranch` in `src/domain/policy.ts` allows only `quellbot/...` and never the default branch; the REST client has no merge call; workflows are hard-denied and the App does not hold the `workflows` permission. | `test/policy.test.ts`, `test/run-e2e.test.ts` ("the fix is never published on the default branch, whatever it is called") |
| 7 | Replayed webhook deliveries produce exactly one run. | `claimDelivery` on `trigger_deliveries`; `insertRunIfNoActive` allows one active run per issue. | `test/webhook.test.ts`, `test/trigger.test.ts` ("second trigger while active is coalesced") |
| 8 | The control plane runs no model or CLI compute. No runner means the feature is off. | `resolveEngine` in `src/features/shared/engine.ts` and `runPlan` return nothing without a runner; `src/features/build/index.ts` refuses with a comment; there is no in-process lane. | `test/build-feature.test.ts` ("with no runner connected it says so on the issue and runs nothing"), `test/runner-selection.test.ts` |
| 9 | Everything the agent produces is untrusted data until validated and gated. | Model JSON is parsed and repaired in `src/features/shared/model-json.ts`; review positions are checked in `src/features/review/positions.ts`; uploads in `fix-upload.ts`; fixes by the gate; earlier model output is fenced as `source="model"`. | `test/model-json.test.ts`, `test/review-positions.test.ts`, `test/injection.test.ts` |

## The policy gate

Before a branch moves, the control plane runs a deterministic check on GitHub's own diff of the staged commit. It is code, not model judgement, and it returns every reason it would block, not just the first.

<DocClip name="policy-gate" caption="The plan leaves the workflow file to a maintainer, but the agent edits it anyway. The policy gate finds the protected path, .github/workflows/ci.yml, and blocks the change: no branch moves, no pull request opens, and the issue says so." />

```mermaid
flowchart TB
  up["Files handed back by the runner"] --> shape{"Well-formed upload?<br/>paths, modes, base64"}
  shape -- no --> crash["Run errors,<br/>nothing written"]
  shape -- yes --> sight{"Hard-deny path, new symlink<br/>or submodule, or over 40 files?"}
  sight -- yes --> block["Blocked by policy<br/>nothing written to GitHub"]
  sight -- no --> stage["Stage an unreferenced commit"]
  stage --> diff["Read GitHub's diff of it"]
  diff --> rules{"Gate rules"}
  rules -- "any rule fails" --> block2["Blocked by policy<br/>no branch moved"]
  rules -- "all pass" --> branch{"quellbot/ branch,<br/>not default, not base?"}
  branch -- no --> err["Run errors"]
  branch -- yes --> pr["Move quellbot/issue-N,<br/>open the pull request"]
  class pr accent
```

| Rule | Configurable? | What it blocks |
| --- | --- | --- |
| Protected paths | No | `.github/workflows/**`, `.github/actions/**`, `action.yml`, `action.yaml`, `CODEOWNERS` (root, `.github/`, `docs/`), `.github/FUNDING.yml`, `.gitmodules`, `.git/**` |
| Symlinks and submodules | No | Any new symlink (mode `120000`) or gitlink (mode `160000`) |
| `paths.deny` | Yes, can only add | Any path matching one of your globs |
| `paths.allow` | Yes | When set, any path outside it |
| File count | Lower only | More than `paths.maxChangedFiles` files (40 at most) |
| Line count | Lower only | More than `paths.maxChangedLines` added plus removed lines (3000 at most) |
| Binary size | No | A binary file over 200 KB |
| Secret scan | No | An added line matching an Anthropic key or subscription token, a GitHub token (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`), a private key block, an AWS access key id or a Google API key. The matched text is never recorded. |

## Credentials

- **At rest.** Model credentials and Fly tokens are encrypted with AES-256-GCM under a key derived from `SECRET_KEY` (SHA-256 of it), with a fresh random IV per value (`encryptSecret` in `src/shared/crypto.ts`). Changing `SECRET_KEY` makes every stored credential unreadable. Disconnecting a credential deletes it.
- **In transit to a runner.** A credential is decrypted only to start a run on your runner, and is passed in the sandbox's environment, because the CLI needs it to call the model. It is never put in a task payload, a URL or a log line.
- **The clone token.** Minted per run, for one repository, `contents: read`, expiring within the hour. It cannot push, open a pull request or read another repository.
- **Runner callback tokens.** Each prompt task and each fix slot has its own 256-bit token, compared in constant time, valid only until the run settles.
- **Logs.** Every log line passes through `redactString` (`src/shared/redact.ts`), which replaces Anthropic keys and tokens, OpenAI API keys, GitHub tokens, bearer tokens and private keys with `[REDACTED]`, and drops fields whose names look like secrets.
- **The console.** Sessions are HMAC-signed cookies. Only members of an account the instance serves can sign in, and membership is re-checked with GitHub every five minutes.
- **What the console prints.** Repository names, run titles, model ids, statuses and every other stored value are escaped before they reach a page, and a link built from stored data is only rendered when it is an `http` or `https` URL. Model ids and Codex efforts are checked when they are saved: the console accepts a model from its lane's catalog or an id of the same shape (a Claude id starts with `claude-`), and refuses anything else with a message rather than storing it.

## Known limitations

These are real gaps today, stated so you can decide where quellbot fits.

- **An allowed host can still carry data out.** The proxy sees host names, not what is sent inside the encrypted connection, so it cannot tell your account at a provider from someone else's. An agent following injected instructions, and given an attacker's own API key or registry token in the text it reads, could send the code it cloned to that attacker's account at the model provider, or publish it as a package to a registry a build may reach. GitHub is closed before the agent starts, which removes the most direct path. Set `SANDBOX_EGRESS_REGISTRIES=none` if your builds do not need to install anything, enable quellbot on repositories whose issues and pull requests come from people you trust, and prefer an API key with a provider spend limit, or a dedicated subscription, over a personal one.
- **Egress is enforced inside the sandbox, by its image.** The firewall and the proxy are part of the sandbox image, not of Fly's or Docker's network. A runner started from an image without them is refused its task, but an operator who sets `SANDBOX_EGRESS=open`, or builds their own image, decides for themselves. On Docker the firewall needs the host kernel's nftables support (any current Linux has it), and a container briefly holds the `NET_ADMIN`, `SETUID`, `SETGID` and `SETPCAP` capabilities while `init.sh` sets up, before it drops them all.
- **Builds run your repository's code.** The agent runs your tests and scripts with its permissions bypassed inside the sandbox. A hostile test file in the repository runs too. The sandbox boundary is what contains it.
- **A blocked change can leave an unreferenced commit.** Hard-denied paths, symlinks and submodules are refused before anything is written, but a change blocked for another reason (a secret-shaped line, too many lines) was already staged as a commit no branch points at. Its id is never posted, but anyone with read access who learns it can fetch it until GitHub garbage-collects it. If the agent wrote a real secret into such a change, rotate the secret.
- **Automatic reviews run for anyone who can open a pull request.** Every new pull request in an enabled repository is reviewed, so on a public repository strangers can spend your budget on reviews. The monthly cap and your provider's spend limit bound it; turn review off for an account under **Triggers** if that is not acceptable. Asking for an answer (`/review`, `/explain`, a mention) takes write access, unless the repository sets `review.allowAnyCommenter` on its default branch.
- **The secret scan and redaction do not know every format.** They cover Anthropic, OpenAI, GitHub, AWS and Google keys and private key blocks. A credential in another format, such as a database password in a connection string, is neither refused nor redacted.
- **The per-run limits bind the CLI, not a hijacked agent.** The runner holds every run to its wall clock, and the Claude Code CLI to its turn limit and, on an API key, its spend limit. The Codex CLI has no turn or spend setting, so a Codex run has only the wall clock. And because the agent holds the credential, an injected agent could call the model outside the CLI until the wall clock ends the sandbox. See [Known limitations](/understand/limitations#spend-and-limits).
- **A Docker runner shares its host.** Give it a host, or at least a Docker daemon, with nothing else of value. See [the Docker runner](/deploy/docker#the-docker-runner).

## Hardening your deployment

1. Install the GitHub App on the repositories that need it, not on all repositories.
2. Protect your default branches and require a review before merging.
3. Keep the App key, the webhook secret, `SECRET_KEY` and `DATABASE_URL` in a secret store, never in the image or a repository.
4. Set a spend limit with Anthropic or OpenAI in addition to quellbot's monthly cap.
5. Use the Fly.io runner for anything beyond a trial: each run gets its own VM.
6. Keep `SANDBOX_EGRESS` at its default, and narrow `SANDBOX_EGRESS_REGISTRIES` to what your builds install from (`none` if nothing).
7. Upgrade when a release carries a security fix; only the latest release gets them.

::: check
- `curl -s -o /dev/null -w '%{http_code}' -X POST https://<your-server>/webhooks/github -d '{}'` prints `401`: unsigned deliveries are refused.
- A comment `/build` from an account with read access starts nothing, and the log shows `lacks write access; nothing started`.
- In a checkout, `node --test test/policy.test.ts test/run-e2e.test.ts` passes: those tests drive a workflow edit, a symlink and a default-branch publish through the real gate and assert that each is refused.
- The server's boot log says `runner egress: locked to the model provider, ...`. A run's sandbox output (on Docker, `DOCKER_RUNNER_LOGS=all`) starts with `egress: proxy on 127.0.0.1:3128`, and any host it refused appears as `egress: refused <host>:<port>`.
:::

::: trouble
**GitHub's Recent Deliveries shows `401` for every delivery.** `GITHUB_WEBHOOK_SECRET` does not match the secret on the App's settings page. Set the same value in both and redeliver one event.

**You think you found a way around one of these rules.** Please do not open a public issue. Report it privately through [Report a vulnerability](https://github.com/abdulmunimjemal/quellbot/security/advisories/new).
:::
