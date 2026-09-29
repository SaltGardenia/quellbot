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
  permission on a repository can start work there.
- **Prompt injection.** Anyone who can write an issue, a pull request, a
  comment or a file can put instructions in front of the model, and quellbot
  cannot prevent that. What it controls is which repository changes can become
  a pull request: before one is opened, the control plane runs a deterministic
  policy gate (not model judgment) that blocks changes to workflows,
  CODEOWNERS, submodules and other hard-denied paths, secret-shaped strings,
  symlinks and oversized diffs. A blocked change never becomes a pull request,
  and its branch is deleted. The gate limits proposed changes only. It does not
  contain an injected agent inside the runner or protect the credentials the
  runner holds; see Known limitations.
- **Changes nobody approved.** quellbot never pushes to a default branch and
  never merges. Its work arrives as a pull request or a comment that a person
  decides on.
- **Runaway spend.** Each run is bounded by a time limit and a turn limit, and
  a monthly cap holds new work once spending crosses it. The monthly cap is a soft stop, so set a spend
  limit with your model provider as well.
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
- Secret-shaped strings are redacted from logs.

## Known limitations

These are real gaps today. We would rather you know them than find out later.

- **Sandbox network egress is not locked down.** The design calls for
  deny-by-default egress from runners, so that a prompt-injected agent has
  nowhere to send what it can read. That is **not built yet**: the runner image
  (`sandbox/Dockerfile`) installs no firewall rules, and a runner can reach any
  host on the internet. An agent that follows injected instructions could send
  out the model credential or the clone token available in its environment.
  The lockdown is tracked in
  [#127](https://github.com/abdulmunimjemal/quellbot/issues/127). Until it
  lands, only enable quellbot on repositories whose issues and pull requests
  come from people you trust, and prefer an API key with a spend limit that you
  can rotate, or a dedicated subscription, over a personal account.
- **The clone token is broader than one repository.** A fix run pushes its
  result to a quarantine branch from inside the runner, using a GitHub App
  installation token. The token expires within an hour, but it carries the
  App's permissions on every repository in the installation, not just the one
  being worked on. The policy gate runs before the pull request is opened, not
  before that push. Install the App only on the repositories that need it, and
  protect your default branches.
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
   infrastructure, plus a short-lived clone token, with deny-by-default egress.
   Work that executes repository code runs in an ephemeral machine that is
   destroyed after the run. (The egress part is not built yet; see Known
   limitations.)
4. All pushes go through the policy gate, and the hard-deny paths are not
   configurable. (Not fully met today: a fix run pushes its quarantine branch
   from the runner before the gate runs, and the gate then decides whether
   that branch becomes a pull request or is deleted. See Known limitations.)
5. Budget: the per-run bound is a hard stop; the monthly cap is a soft stop
   that holds new work of every kind (fix, build, review, CI triage, reply).
6. quellbot never pushes to a default branch, never merges, and never edits
   `.github/workflows/**`. The App does not request the `workflows`
   permission. (quellbot's own code never does these things, but the token a
   runner holds could push to an unprotected default branch if an injected
   agent misused it. Protect your default branches.)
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
- Upgrade when a release carries a security fix.
