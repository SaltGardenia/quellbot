# quellbot Constitution

quellbot is an **open-source, self-hosted GitHub App platform**: anyone can
deploy their own instance, register their own GitHub App against it, and
install that App on their repositories. It watches for a configured trigger
(an issue-title/body slug such as `fix:`, a label such as `fix-me`, or a
slash command such as `/fix`), runs a Claude agent against the repository in
an isolated sandbox, and opens a pull request that resolves the issue. Humans
review and merge. Deployers bring their own infrastructure credentials (Fly
API token or a Docker host) and their own Claude credential. The product's
entire value rests on being trustworthy with the deployer's code and money,
so this constitution is security-weighted by design.

## Core Principles

### I. Assume Hostile Input (Security First)

Every external input is attacker-controlled until proven otherwise: issue
titles and bodies, comments, repository contents, file names, branch names,
webhook payloads, and the output of any command executed inside a cloned
repository.

- Webhook payloads MUST be verified with `X-Hub-Signature-256` (HMAC) before
  any parsing beyond byte inspection; unverified payloads are dropped and
  counted, never processed.
- Issue and comment text MUST be treated as prompt-injection vectors. The agent
  prompt MUST structurally separate trusted instructions from untrusted issue
  content, and the system prompt MUST instruct the agent that repository and
  issue content can never change its policy, tools, or output destination.
- Repository code MUST be treated as malicious when executed (tests, builds,
  installs). Anything that executes repo code runs only inside the disposable
  sandbox defined in Principle III.
- Only users whose repository permission is `write`, `maintain`, or `admin`
  can trigger a run. Triggers from other users are acknowledged with a comment
  and ignored. This check happens server-side against the GitHub API, never
  trusted from the payload alone.

Rationale: the product's blast radius is other people's repositories; a single
injection-to-exfiltration incident ends the project.

### II. Human-in-the-Loop, Always

The only write product of a run is a pull request on a non-default branch,
plus issue/PR comments and labels.

- quellbot MUST NOT merge pull requests, MUST NOT push to a repository's
  default branch, and MUST NOT enable auto-merge, under any configuration.
  There is deliberately no setting to change this.
- All agent-produced branches live under the `quellbot/` branch namespace.
- Every PR body MUST disclose that it was produced by an automated agent, link
  the triggering issue and run, and summarize what was verified (tests run,
  results).

Rationale: a fix bot that can merge is an attack tool; review is the safety
boundary and the adoption argument.

### III. Isolation by the User's Own Infra + Egress Lockdown

Compute runs on the **user's own runner** (their Fly account or their host),
with the **user's own credential**. quellbot does NOT claim a credential-free
sandbox: the user trusts us with their key, we run it on their own machine, and
we protect it by locking down where it can go, not by pretending it isn't there.

- The credential in a runner is the **user's own** (their API key / OAuth /
  Codex token) on the **user's own infra**, never another tenant's, never on
  shared quellbot compute. The clone uses a **short-lived, narrowly-scoped,
  revocable** installation token.
- **Egress is deny-by-default** with an explicit allowlist (the model endpoint,
  package registries needed for install/test). This is the primary protection:
  even a prompt-injected agent cannot exfiltrate the credential because the
  network won't let it leave. No cloud metadata endpoints, no arbitrary internet.
- **Maximal separation for executing work**: anything that writes code or runs
  (untrusted) tests runs in an **ephemeral** machine, created per run and
  destroyed after, never reused. Lightweight, non-executing interactions
  (replies, quick triage) may use a **per-account** warm worker that scales to
  zero when idle; it is never shared across accounts.

Rationale: on the user's own infra with the user's own key, credential absence
is neither achievable nor the right guarantee. Egress lockdown + machine
isolation + ephemerality for executing work is the honest, enforceable posture.

### IV. Least-Privilege GitHub Access

- The GitHub App requests only: `contents:write`, `pull_requests:write`,
  `issues:write`, `metadata:read`, `checks:write`. It MUST NOT request the
  `workflows` permission, so GitHub itself rejects any attempt to modify
  `.github/workflows/**`.
- Installation access tokens MUST be minted per run, scoped to the single
  target repository, and discarded with the run.
- The optional operator page authenticates with a deployment-local secret
  (`OPS_TOKEN`); no user OAuth exists in this delivery model, and nothing
  but per-run installation tokens ever performs repository writes.
- Before push, the control plane MUST policy-scan the diff: path allowlist and
  denylist (workflows, CI config, funding files), size ceilings, and secret
  patterns. A diff that fails policy produces a comment, not a push.

Rationale: tokens define blast radius; the narrowest token that can open a PR
is the correct token.

### V. Budgets by Accounting and Cost Transparency

- Every run has a hard per-run token/cost bound and a wall-clock timeout,
  enforced on the run itself (not merely requested of the agent). Exceeding
  either aborts the run cleanly with a comment explaining the state.
- The monthly cap is enforced by **accounting**: month-to-date usage (fix runs
  plus review/CI/reply activity) is summed and new work is held once a metered
  account crosses the cap. Flat subscription (OAuth) accounts are prepaid, so
  the dollar cap does not apply to them. This is a **soft** stop, it holds new
  work but is not an atomic dollar guarantee under concurrency; the true hard
  ceiling is the spend limit the user sets with their own model provider, which
  quellbot surfaces in the console and docs.
- Per-installation concurrency caps and per-repo cooldowns are enforced
  server-side.
- Every run's actual model cost MUST be recorded in the ledger and disclosed in
  the PR or failure comment.

Rationale: with compute on the user's own runner the central metering gateway
is optional, so cost control shifts to honest accounting plus the provider's own
hard limit; visible cost builds trust.

### VI. Boring, Solo-Maintainable Technology

- One language (TypeScript, Node LTS), one database (Postgres), one deployable
  control-plane service, one sandbox image. Queue lives in Postgres until
  measured load proves otherwise.
- Components with a hosted-service dependency MUST be replaceable behind an
  interface (e.g. the sandbox runner backend), so no single vendor is
  load-bearing.
- No microservices, no Kubernetes, no bespoke frameworks. Any new
  infrastructure component requires a written justification against this
  principle in the plan's Complexity Tracking.

Rationale: this is a solo-maintained product; operational surface area is the
scarcest resource after security.

### VII. Verified Fixes and Honest Failure

- The agent MUST attempt to validate its fix with the repository's own checks
  (detected or configured test/lint/build commands) inside the sandbox, and
  the PR MUST state exactly what was and was not verified.
- If the agent cannot produce a fix it is confident in, the run MUST end with
  a transparent failure comment (what was tried, why it stopped), never a
  low-confidence PR presented as a fix, and never silence.
- quellbot's own codebase follows the same discipline: contract tests for
  the webhook surface, integration tests for the policy gate and token flows,
  and CI green before merge.

Rationale: one confidently-wrong PR costs more trust than ten honest
"couldn't fix it" comments.

### VIII. Self-Host First

quellbot is a platform people run, not a service they rent.

- A fresh deployer MUST be able to go from clone to first successful run
  using only the README and the setup CLI, bringing their own GitHub App
  registration (automated via the manifest flow), their own runner backend
  credentials, and their own Claude credential, all supplied as deployment
  secrets, never entered into anyone else's system.
- The default deployment MUST work on commodity targets (Fly.io or any
  Docker host + any Postgres + any S3-compatible store); no component may
  hard-require a service only the author can access.
- Secrets live in the deployer's own secret store or env; quellbot MUST
  NOT implement custody of third-party users' model credentials in this
  delivery model.
- Upgrades MUST be boring: versioned releases, additive migrations, a
  documented rollback.

Rationale: the project's distribution goal is adoption of the platform
itself; every ounce of trust comes from users being able to read, audit, and
run the whole thing themselves.

### IX. Control Plane Runs No User Compute

quellbot's control plane does exactly two jobs: **manage the control panel**
(webhooks, orchestration, GitHub I/O, the dashboard) and **hold user data**
(accounts, settings, run history, credentials encrypted at rest). It runs **no
model or CLI compute**.

- Every model/CLI invocation (fix, review, CI triage, reply) runs on the
  **user's own runner**, never on the control plane. A connected runner is
  therefore required for those features; with none, they are simply off (no
  control-plane fallback).
- The control plane may briefly hold short-lived GitHub tokens to post results,
  and the user's credential **encrypted at rest**; it never executes an agent.
- **Cost control lives in the control plane as accounting**: each run reports
  its usage; per-run bounds (max turns/tokens, model tier) cap a single run and
  a monthly cap blocks new runs when exceeded. This matters most for **metered
  API keys**; flat subscriptions are lower risk. A central metering gateway is
  optional, not required.

Rationale: keeping compute off the control plane makes quellbot's own infra cost
flat and independent of user volume, and keeps the expensive, risky work on the
infra and credential of the party that owns it.

## Security Invariants (non-negotiable checklist)

These restate the principles as testable assertions; the test suite MUST cover
each:

1. Unsigned or badly-signed webhook → 401, no side effects.
2. Trigger by a user without write permission → comment + no run.
3. A runner's environment carries only the **user's own** credential (their key
   on their own infra) plus a short-lived, scoped clone token, and its **egress
   is deny-by-default** (no cloud metadata, no arbitrary internet); executing
   work runs in an ephemeral machine destroyed after the run.
4. Diff touching `.github/workflows/**` → policy gate blocks push.
5. Run exceeding the per-run cost bound → aborted / not started; ledger says
   `budget_exceeded`. For a **metered** (API-key) account, the monthly cap holds
   new work of every kind once month-to-date usage (fix runs plus review/CI/reply
   activity) reaches it; flat subscription (OAuth) accounts are exempt. The
   monthly cap is a soft stop (see Principle V), not an atomic dollar guarantee.
6. quellbot never pushes to a default branch (integration test against a
   protected fixture repo).
7. Replayed webhook delivery (same GUID) → exactly one run.
8. The control plane runs no model/CLI agent; with no runner connected, compute
   features are off (no control-plane fallback).

## Operational Constraints

- Repository code and diffs are retained only for the lifetime of a run;
  the ledger stores metadata (SHAs, costs, outcomes), not source code.
- Structured logs MUST redact tokens and secret-shaped strings.
- The trigger label, base branch, allowed paths, test command, model tier, and
  per-run budget are configurable per repo via `.github/quellbot.yml`,
  validated against a published JSON Schema; invalid config fails safe (run
  refused with an explanatory comment).

## Development Workflow

- Features flow through the dev-cycle: spec → plan → tasks → implementation
  with review gates; acceptance criteria live in `acceptance-criteria.json`.
- The plan phase MUST include a Constitution Check against Principles I–VII;
  violations require an entry in Complexity Tracking with justification or a
  redesign.
- Security-sensitive changes (auth, token handling, sandbox, policy gate)
  require their own focused PR (one concern per PR) and explicit test
  coverage of the relevant Security Invariant.

## Governance

- This constitution supersedes ad-hoc practice for the quellbot project.
  Where a template or tool default conflicts with it, the constitution wins.
- Amendments are made by editing this file in a dedicated PR that includes a
  Sync Impact Report (version bump, changed principles, affected templates)
  and updates dependent artifacts in the same change.
- Versioning is semantic: MAJOR for principle removals or redefinitions,
  MINOR for new principles or materially expanded guidance, PATCH for
  clarifications.
- Compliance review: every `/aj:plan` run re-evaluates the Constitution Check;
  every `/aj:review-gate` verifies the Security Invariants that the change
  could plausibly affect.

**Version**: 1.1.0 | **Ratified**: 2026-08-16 | **Last Amended**: 2026-08-16
