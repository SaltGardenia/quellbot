# Security policy

quellbot runs an AI agent that reads your code and proposes changes to it, so
security is the core of the design rather than an extra. This page says how to
report a problem, which versions get fixes, what quellbot defends against, and
where it falls short today.

## Reporting a vulnerability

Please report security problems privately, through GitHub's
**[Report a vulnerability](https://github.com/abdulmunimjemal/quellbot/security/advisories/new)**
button on the repository's Security tab. Only the maintainers can see the
report, and we can work on the fix and the advisory together in the same place.

Do not open a public issue, Discussion or pull request for a vulnerability.

A useful report includes:

- what an attacker can do, and what they need first (a GitHub account, write
  access to a repository, the ability to open an issue, access to the runner),
- steps to reproduce, or a proof of concept,
- the quellbot version or commit, and whether the runner is Fly or Docker.

We aim to acknowledge a report within a few days, agree on a fix and a
disclosure date with you, and credit you in the advisory unless you would
rather not be named. quellbot is maintained by volunteers, so there is no
formal response-time guarantee and no bug bounty.

## Supported versions

Only the **latest release** receives security fixes. quellbot is self-hosted,
so a fix reaches you only when you upgrade: watch the repository's releases and
follow the [upgrade guide](docs/deploy/upgrading.md).

## What quellbot protects against

A self-hosted quellbot has three parts: the **control plane** (a Node server
and its Postgres database, run by your team), the **GitHub App** your team
creates, and **runners** (throwaway Fly Machines or Docker containers) where
the Claude Code or Codex CLI actually runs.

The main threats, and the answer to each:

- **Forged or replayed webhooks.** Every delivery's signature is checked before
  anything else happens, and a replayed delivery is recognised and produces no
  second run.
- **Strangers triggering runs.** Only people with write, maintain or admin
  permission on a repository can start work there. Asking for an answer on a
  pull request (`/review`, `/explain`, an @-mention) takes the same access by
  default, since each answer spends the team's model budget; a repository can
  open that to anyone who can comment with `review.allowAnyCommenter` on its
  default branch.
- **Prompt injection.** Anyone who can write an issue, a pull request, a
  comment or a file can put instructions in front of the model, and quellbot
  cannot prevent that. What it controls is which repository changes can become
  a pull request: before one is opened, the control plane runs a deterministic
  policy gate (not model judgment) that blocks changes to workflows,
  CODEOWNERS, submodules and other hard-denied paths, secret-shaped strings,
  symlinks and oversized diffs. The runner cannot push: it hands the changed
  files back, and the control plane gates them before any branch moves, so a
  blocked change never becomes a pull request and never reaches a branch. The
  gate limits proposed changes only; what contains an injected agent inside
  the runner is the egress lockdown below.
- **An injected agent sending out what it can read.** Runner egress is
  deny-by-default. At boot, before anything untrusted runs, the sandbox image
  installs a firewall that lets only its own allowlisting proxy leave the
  machine, and the proxy lets a connection through only to the run's model
  provider, the control plane's callback URL, `github.com` while the
  repository is cloned (closed before the agent starts) and, for a build, the
  package registries the deployment allows (`SANDBOX_EGRESS_REGISTRIES`). DNS
  and every other host are refused. The agent runs as an unprivileged user
  with no capabilities, so it cannot undo any of this, and the control plane
  hands no task to a runner that did not lock itself down. The details are in
  the [security model](docs/understand/security.md#runner-egress).
- **Changes nobody approved.** quellbot never pushes to a default branch and
  never merges. Its work arrives as a pull request or a comment that a person
  decides on.
- **Runaway spend.** The runner stops each run at its time limit and its turn
  limit, and a run on an Anthropic API key at its per-run spend limit; it
  reports back what the run cost, which counts toward the monthly cap. The
  monthly cap holds new work once spending crosses it. It is a soft stop, so
  set a spend limit with your model provider as well. The turn and spend
  limits bind the CLI; an injected agent holds the credential and could spend
  outside it until the wall clock ends the sandbox.
- **Model work on the control plane.** The control plane never runs a model or
  an agent CLI itself. If no runner is connected, those features are off.

### Where secrets live

- The GitHub App private key, the webhook secret and the database URL live in
  the control plane's environment.
- Model credentials (an API key or a subscription token) and runner tokens are
  stored in the database, encrypted at rest with AES-256-GCM under a key
  derived from the deployment's `SECRET_KEY`, because a run has
  to start when a webhook arrives and nobody is at a keyboard. They are
  decrypted only to start a run on your own runner, and are deleted when you
  disconnect them.
- The credential itself is passed to the runner as an environment variable,
  because the Claude Code or Codex CLI inside it needs it to call the model.
  The runner is destroyed when the run ends.
- The GitHub token a runner gets is minted per run for the one repository it
  works on, with read access to its contents and nothing else, and expires
  within an hour. It cannot push, open a pull request or reach another
  repository. The control plane's own installation token never leaves it.
- Secret-shaped strings are redacted from logs.

## Known limitations

These are real gaps today. We would rather you know them than find out later.

- **An allowed host can still carry data out.** Egress is filtered by host
  name; the proxy cannot see inside the encrypted connection, so it cannot tell
  your account at a provider from an attacker's. An agent that follows
  injected instructions and is handed an attacker's own API key or registry
  token could send the code it cloned to that attacker's account at the model
  provider, or publish it to a package registry a build may reach. Set
  `SANDBOX_EGRESS_REGISTRIES=none` if your builds install nothing, only enable
  quellbot on repositories whose issues and pull requests come from people you
  trust, and prefer an API key with a spend limit that you can rotate, or a
  dedicated subscription, over a personal account.
- **The lockdown lives in the sandbox image.** The firewall and the proxy are
  installed by the image's own init script, not by Fly's or Docker's network.
  `SANDBOX_EGRESS=open` turns them off (the server warns at boot), and a custom
  image without them is refused its task. On Docker the host kernel needs
  nftables support, and each container holds a few setup capabilities until
  the init script drops them.
- **A blocked change can leave an unreferenced commit behind.** To gate a fix
  on GitHub's own diff, the control plane writes the runner's files as a commit
  that no branch points at, and gates that. Workflow files, other hard-denied
  paths, symlinks and submodules are refused before anything is written, but a
  change blocked for another reason (a secret-shaped string, too many lines)
  stays in the repository as an unreachable object until GitHub
  garbage-collects it. Nothing links to it and its id is never posted, but
  anyone with read access who learns the id can fetch it. If the agent wrote a
  real secret into such a change, rotate that secret.
- **Runner machines are yours to secure.** A Docker runner shares its host with
  whatever else runs there. Give it a host, or at least a Docker daemon, that
  holds nothing else of value.

## The invariants

These nine rules are the security requirements quellbot is built to. They
are release gates: a change that weakens one is not merged. Most are enforced in code and
covered by tests today. Where the code does not yet meet a rule, the rule says
so and the gap is described under Known limitations above.

1. Webhook handlers verify the signature before any side effect or GitHub
   call.
2. Only an actor with write, maintain or admin permission can trigger a run.
3. A runner carries only the user's own credential, on the user's own
   infrastructure, plus a short-lived, read-only clone token for the one
   repository it works on, with deny-by-default egress.
   Work that executes repository code runs in an ephemeral machine that is
   destroyed after the run.
4. All pushes go through the policy gate, and the hard-deny paths are not
   configurable. A runner cannot push at all; only the control plane moves a
   branch, and only after the gate has passed the change.
5. Budget: the per-run bound is a hard stop; the monthly cap is a soft stop
   that holds new work of every kind (plan, build, review, CI triage, reply,
   labels, release notes).
   The runner enforces the per-run bound itself: a wall clock on every step,
   the CLI's turn limit, and on an Anthropic API key the CLI's spend limit
   (checked between model calls, so a run can overshoot by its last call). The
   Codex CLI has no turn or spend setting, so on the Codex lane the wall clock
   is the bound.
6. quellbot never pushes to a default branch, never merges, and never edits
   `.github/workflows/**`. The App does not request the `workflows`
   permission. The control plane only ever moves a branch under `quellbot/`,
   never the default branch, and the token a runner holds is read-only, so an
   injected agent cannot push anywhere.
7. Replayed webhook deliveries produce exactly one run.
8. The control plane runs no model or CLI compute. If no runner is available,
   the feature is off for that account; there is no in-process fallback.
9. Everything the agent produces is untrusted data until it has been validated
   and gated.

## Hardening your deployment

- Install the GitHub App on the repositories that need it, not on "All
  repositories".
- Turn on branch protection for default branches, and require a review before
  merging.
- Keep the control plane's environment (App key, webhook secret,
  `SECRET_KEY`, database URL) in a secret store, never in the image or the repository.
- Set a spend limit with Anthropic or OpenAI in addition to quellbot's budget.
- Keep `SANDBOX_EGRESS` at its default (`locked`), and narrow
  `SANDBOX_EGRESS_REGISTRIES` to what your builds install from.
- Upgrade when a release carries a security fix.
