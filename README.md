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

quellbot is a **hosted service**: sign in at
[console.quellbot.dev](https://console.quellbot.dev), install the GitHub App,
connect a model credential and your Fly.io account, and it works on its own.
We run the control plane and hold your credential encrypted at rest, so we can
hand it to a machine in **your own** Fly account for the duration of a run. The
control plane itself runs no agent compute. Public repositories are free,
unlimited, forever; private repositories are part of
[quellbot Pro](https://quellbot.dev/pricing).

This repository is the service's source code. It is **proprietary** (see
[LICENSE](LICENSE)) and is not offered for self-hosting; there is no supported
way to run your own instance.

> Status: **v0.1, public beta.** The full pipeline (fix, review, CI triage,
> replies, release notes) is implemented, deployed, and running against live
> GitHub, Postgres, and Fly Machines, behind the swappable ports in `src/ports/`.

## Why it is safe

The security model is the product. Eight invariants (see
[SECURITY.md](SECURITY.md)) are enforced by tests:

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
- **Budgets** are enforced by accounting: each run reports its cost, the per-run
  bound is a hard gateway debit on a single run, and a monthly cap holds new work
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
pnpm dev             # boot the HTTP edge on :8788
```

Try the running server:

```bash
curl localhost:8788/healthz

# a signed webhook (uses the dev default secret unless GITHUB_WEBHOOK_SECRET is set)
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
  allowAuthorTrigger: false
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
```

The model **lane** (Claude or Codex), model, and reasoning effort are set per
account and can be overridden per repo from the dashboard (**Connections →
Model lane**, **Repositories → Configure**).

### Billing

Billing is **off unless configured**, so a development instance has no plans,
no upsell, and gates nothing. Setting all of these turns it on:

```bash
DODO_PAYMENTS_API_KEY=dodo_test_...     # or dodo_live_...
DODO_PAYMENTS_WEBHOOK_KEY=whsec_...     # from Developer -> Webhooks
DODO_PRO_PRODUCT_ID=pdt_...             # the Pro subscription product
DODO_PAYMENTS_ENVIRONMENT=live_mode     # optional; ANY other value means test
DODO_PRO_YEARLY_PRODUCT_ID=pdt_...      # the yearly Pro product
DODO_PRO_PRICE_LABEL="$29/mo"           # optional, display only
DODO_PRO_YEARLY_PRICE_LABEL="$290/yr"   # optional, display only
```

`DODO_PAYMENTS_ENVIRONMENT` defaults to **test**, unlike Dodo's own SDK, which
defaults to live: only the exact string `live_mode` charges real cards, so a
missing or misspelled value can never do it by accident.

Point a Dodo webhook at `https://<host>/webhooks/dodo` and subscribe it to
the `subscription.*` events. That endpoint is the only thing that grants or
revokes a plan; returning from checkout proves nothing, since anyone can visit
the return URL.

With billing on: **public repositories are free for everyone, unlimited**, and
private repositories need an active plan. A run on a private repo without one is
skipped silently on GitHub and recorded in the console, so nobody's pull request
carries a billing notice.

## Architecture

```
GitHub --webhook--> [ingest: verify + dedup + route] --> [trigger evaluation]
                                                              |
                                                         [run lifecycle]
   clone (installation token) -> stage workspace -> [ YOUR machine: agent + your cred ]
                                                              |  git bundle + report
                            [policy gate] -> push branch -> open PR   |
                                   ^                                  |
                            [model gateway: atomic budget debit] <----+
```

Layout:

- `src/domain/` — pure logic: state machine, slug detection, glob matcher, the
  policy gate, budget math. Zero dependencies, exhaustively tested.
- `src/orchestrator/` — trigger evaluation and the run lifecycle.
- `src/gateway/` — model-cost metering and budget enforcement.
- `src/config/` — repo-config schema, validation, and deployment caps.
- `src/ports/` — the interfaces every external system is reached through.
- `src/adapters/` — implementations of those ports: Postgres stores, the REST
  GitHub client, and the Fly Machines sandbox runners (in-memory and
  local variants back the tests and dev).
- `src/shared/` — the review engine, the Claude/Codex CLI wrappers, cost, and
  credential verification.
- `src/server/` — the control plane: webhook ingest, the SSR dashboard, and the
  model gateway.
- `packages/connect/` — the `quellbot-connect` CLI users run to connect
  credentials without pasting secrets.
- `test/` — unit, contract, integration, and red-team suites.

The full spec, plan, data model, and interface contracts live in
[`.devcycle/features/001-issue-to-pr-agent/`](.devcycle/features/001-issue-to-pr-agent/).

## Roadmap

- **GitHub coding-agent registration** so `@quellbot` appears in the mention
  autocomplete like Copilot and Codex (today the mention works when typed, but
  is not offered in the picker).
- **Review config in the dashboard**: expose `review.verdicts`/`profile`/
  `instructions`/`ignore` in the Repositories → Configure modal, not only in
  `.github/quellbot.yml`.
- **Stricter isolation**: keep the model credential in the gateway for the Fly
  path too, and gate-before-push via a returned bundle rather than a quarantine
  branch.
- **Org / team installs** reflected in the dashboard (today it binds to the
  account you sign in as).

## License

All rights reserved. See [LICENSE](LICENSE). quellbot is a hosted service at
[console.quellbot.dev](https://console.quellbot.dev); this source is not
licensed for reuse, redistribution, or self-hosting.
