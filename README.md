# quellbot

**An AI teammate for your whole dev loop.** quellbot is a GitHub App that
works alongside your team across the whole cycle:

- a `quell:` bug issue becomes a **pull request** (built in an ephemeral machine in your own cloud),
- every new PR gets an **inline review** against your repo's conventions, with
  committable suggestions, a per-file walkthrough, and an **Approve / Request
  changes** verdict,
- a failed **CI run or deploy** gets a root-cause comment,
- mention **`@quellbot`** on a thread and it replies, grounded in the diff.

Everything lands as a PR or a comment **you** approve. It never merges for you,
never touches your default branch, and never edits your CI.

Two model **lanes** are supported as peers: **Claude** (Anthropic) and
**Codex** (OpenAI). You bring your own model credential and your own runner
either way, and every model call runs on **your** infrastructure.

quellbot is **free, open-source and self-hosted**. Your team runs its own
instance for its own GitHub organisation: the control plane (a small Node
server and a Postgres database) plus throwaway sandboxes on **Fly.io**
(recommended) or **Docker** where the agents actually run. There is no hosted
service and nothing to pay for; you only pay your own model and cloud bills.

> Status: the project is being prepared for its first open-source release.
> To try it, follow the [15-minute quickstart](docs/start/quickstart.md)
> (Docker Compose on one machine); to run it for a team,
> [deploy on Fly.io](docs/deploy/fly.md).

## Why it is safe

The security model is the product. Nine invariants (see
[SECURITY.md](SECURITY.md)) define the intended security boundary; SECURITY.md
also lists where the code does not meet them yet:

- **Compute runs on your own infra, with your own credential.** Every model
  run (fix, build, review, CI triage, reply) happens in an ephemeral machine in
  your own Fly account, destroyed after the run. The control plane runs no
  agent compute at all: it does orchestration, GitHub I/O, the dashboard, and
  your data. If no runner is connected, those features are simply **off** for
  your account, and nothing silently runs on ours instead.
- **Your credential, protected by egress rather than absence.** We don't claim
  a credential-free sandbox: your key runs on your own machine, and what
  protects it is **deny-by-default egress** (a prompt-injected agent can't send
  it anywhere) plus the per-run machine being thrown away. Pushing and PR
  creation happen on the control plane, after a deterministic policy gate.
- **Budgets** are enforced by accounting: each run reports its cost, a run is
  bounded by its time and turn limits, and a monthly cap holds new work
  of every kind (fixes, builds, reviews, CI triage, replies) once metered spend
  crosses it. The monthly cap is a soft stop, so for a guaranteed dollar ceiling
  set a spend limit with your model provider (Anthropic / OpenAI) as well.
- A Claude **subscription OAuth token** (`claude setup-token`) is the primary,
  recommended credential, so your cost is predictable. An API key is supported
  too.

## Development

Requires Node 22+ (uses native TypeScript execution) and pnpm.

```bash
pnpm install         # dev tooling only (typescript, @types/node)
pnpm test            # run the full suite (zero external services)
pnpm check           # typecheck
pnpm demo            # watch the pipeline end to end with in-memory stores
pnpm dev             # boot the HTTP edge on :8788, with NODE_ENV=development
pnpm doctor          # check a deployment's settings, database, App, webhooks and runner
```

`pnpm dev` sets `NODE_ENV=development`, so the server starts without a GitHub
App, a database or secrets, on development stand-ins. Started any other way,
the server refuses to boot until every required setting is present and valid,
and lists every problem at once; see the
[environment reference](docs/configure/environment.md).

With `DATABASE_URL` set, the server keeps its state in Postgres and brings the
schema up to date at boot from the numbered migrations in `src/db/migrations/`
(`pnpm migrate` does the same by hand). To run the Postgres integration tests
against a throwaway database:

```bash
# with DATABASE_URL exported as in CONTRIBUTING.md
docker compose up -d postgres
pnpm migrate
pnpm test
```

Try the running server:

```bash
curl localhost:8788/healthz

# a signed webhook (pnpm dev uses the development secret unless GITHUB_WEBHOOK_SECRET is set)
BODY='{"action":"opened","issue":{"title":"fix: boom","body":null}}'
SIG="sha256=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac dev-webhook-secret | sed 's/^.*= //')"
curl -X POST localhost:8788/webhooks/github \
  -H "x-github-event: issues" -H "x-github-delivery: d-1" \
  -H "x-hub-signature-256: $SIG" -d "$BODY"
```

You will see the forged-signature path (`401`), the replay-dedup path
(`duplicate_delivery`), and the accepted slug trigger.

## Configuration

Every deployment value is an environment variable (see
[`.env.example`](.env.example)); a fresh deployment fails fast at boot with the
names of anything missing. Per-repository behavior is set in
`.github/quellbot.yml`, validated against
[`docs/schemas/quellbot-config.schema.json`](docs/schemas/quellbot-config.schema.json):

```yaml
version: 1
trigger:
  slugs: ["quell:", "build:", "fix:"]   # a NEW issue starting with one of these auto-starts
  slugTriggerEnabled: true # false: nothing auto-starts; /plan and /build still work
issues:
  autoBuild: true             # false: post the plan and wait for a /build reply
  labeling:
    enabled: true             # triage labels on newly opened issues
run:
  modelTier: sonnet        # or: opus
  budgetCents: 100         # per-run ceiling (also clamped to the deployment cap)
paths:
  allow: []                # empty = everything except the hard-deny list
  deny: []                 # CI workflows, CODEOWNERS, FUNDING, submodules are always denied
review:                    # automatic PR review
  profile: default         # default | chill (no nits) | assertive (also minor wins)
  verdicts: true           # true: blocker -> Request changes, clean -> Approve; false: always Comment
  ignore: []               # globs excluded from review (lockfiles, generated, vendored)
  instructions: ""         # extra guidance appended to the reviewer prompt
  allowAnyCommenter: false # true: anyone who can comment may /review, /explain or @-mention
releaseNotes:
  enabled: true            # false: no release-notes drafts on published releases
```

The model **lane** (Claude or Codex), model, and reasoning effort are set per
account and can be overridden per repo from the dashboard (**Connections →
Model lane**, **Repositories → Configure**).

## Architecture

```
GitHub --webhook--> [ingest: verify + dedup + route] --> [trigger evaluation]
                                                              |
                                                         [run lifecycle]
   clone (read-only token, one repo) -> [ YOUR machine: agent + your cred ]
                                                              |  changed files
             stage unreferenced commit <----------------------+
                         |
            [policy gate] -> point quellbot/issue-N at it -> open PR
```

Layout:

- `src/domain/`: pure logic: state machine, slug detection, glob matcher, the
  policy gate. Zero dependencies, exhaustively tested.
- `src/orchestrator/`: trigger evaluation and the run lifecycle.
- `src/config/`: repo-config schema, validation, and deployment caps.
- `src/ports/`: the interfaces every external system is reached through.
- `src/adapters/`: implementations of those ports: Postgres stores, the REST
  GitHub client, the Fly Machines and Docker sandbox runners, alert mail,
  and the calls to the model and Fly APIs (in-memory variants back the tests).
- `src/lanes/`: the claude and codex lanes and the model catalog.
- `src/shared/`: small utilities: crypto, redaction, logging, errors and cost math.
- `src/server/`: the composition root (`main.ts`) and the console wiring.
- `src/http/` and `src/webhooks/`: the HTTP routes (webhook ingest, runner
  callbacks, connect, health) and all webhook event routing.
- `src/features/`: build, review, replies, CI triage, release notes and issue
  labels, the work a webhook starts.
- `src/console/`: the server-rendered console, its routes, views,
  stylesheet and script.
- `packages/connect/`: the `quellbot-connect` CLI users run to connect
  credentials without pasting secrets.
- `test/`: unit, contract, integration, and red-team suites.

The full spec, plan, data model, and interface contracts live in
[`.devcycle/features/001-issue-to-pr-agent/`](.devcycle/features/001-issue-to-pr-agent/).

## Roadmap

- **GitHub coding-agent registration** so `@quellbot` appears in the mention
  autocomplete like Copilot and Codex (today the mention works when typed, but
  is not offered in the picker).
- **Review config in the dashboard**: expose `review.verdicts`/`profile`/
  `instructions`/`ignore` in the Repositories → Configure modal, not only in
  `.github/quellbot.yml`.
- **Stricter isolation**: keep an API key off the runner behind a metering
  proxy.

## License

quellbot is free software, released under the
[GNU Affero General Public License v3.0](LICENSE). You may run it, study it,
change it and share it. If you run a modified version as a service for other
people, the AGPL requires you to offer them your source code.

The name and logos are covered by the [trademark policy](TRADEMARKS.md).
Contributions are welcome under the [Contributor License Agreement](CLA.md);
start with [CONTRIBUTING.md](CONTRIBUTING.md). Questions go to
[SUPPORT.md](SUPPORT.md), and security reports to [SECURITY.md](SECURITY.md).
