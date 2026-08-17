# quellbot

**Turn issues into pull requests.** quellbot is an open-source, self-hosted
GitHub App: put a `fix:` slug on a new issue (or a `fix-me` label on an
existing one) and a Claude agent fixes it in a credential-free sandbox and
opens a pull request. You review and merge. It never merges, never touches
your default branch, and never modifies your CI workflows.

You run your own instance with your own GitHub App, your own runner (Fly.io or
Docker), and your own Claude credential. Nobody else holds your secrets.

> Published as the npm package **`quellbot`** (`npm i -g quellbot` gives you the
> `quellbot` command).

> Status: **v0.1, MVP core.** The domain pipeline (trigger evaluation, the run
> state machine, the budget-metering gateway, the diff policy gate, PR/comment
> rendering) is implemented and covered by a green test suite. The live GitHub,
> Postgres, and sandbox-runner adapters are the remaining integration work
> (see [Roadmap](#roadmap)). Everything is designed so those are thin, swappable
> adapters behind the ports in `src/ports/`.

## See it work in 10 seconds

No credentials needed. This drives the whole pipeline with in-memory stores and
a fake agent, and prints the progress comments and the final PR body:

```bash
pnpm demo
```

## Why it is safe

The security model is the product. Seven invariants (see
[SECURITY.md](SECURITY.md)) are enforced by tests:

- The **sandbox holds no credentials**. The agent reaches the model only through
  a budget-capped gateway token; pushing and PR creation happen on the control
  plane, after a deterministic policy gate.
- **Prompt injection has no exfiltration path**: deny-by-default egress + no
  secrets in the environment. The worst an injected agent can do is produce a
  diff, which the policy gate blocks (workflow edits, secrets, oversized changes,
  symlinks/submodules, out-of-allowlist paths).
- **Hard budgets** are enforced where the money moves, by an atomic debit at the
  gateway, not by asking the agent nicely.
- A Claude **subscription OAuth token** (`claude setup-token`) is the primary,
  recommended credential, so your cost is predictable. An API key is supported
  too.

## Local development

Requires Node 22+ (uses native TypeScript execution) and pnpm.

```bash
pnpm install         # dev tooling only (typescript, @types/node)
pnpm test            # run the full suite (76 tests, zero external services)
pnpm check           # typecheck
pnpm demo            # watch the pipeline end to end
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
  label: fix-me
  slugs: ["fix:"]          # auto-trigger on new issues whose title/body starts with this
  allowAuthorTrigger: false
run:
  modelTier: sonnet        # or: opus
  budgetCents: 100         # per-run ceiling (also clamped to the deployment cap)
paths:
  allow: []                # empty = everything except the hard-deny list
  deny: []                 # CI workflows, CODEOWNERS, FUNDING, submodules are always denied
```

## Architecture

```
GitHub --webhook--> [ingest: verify + dedup + route] --> [trigger evaluation]
                                                              |
                                                         [run lifecycle]
   clone (installation token) -> stage workspace -> [ sandbox: agent, no creds ]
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
- `src/adapters/` — implementations of those ports (in-memory today; Postgres,
  Octokit, and Fly/Docker runners are the integration adapters to add).
- `src/server/` — the HTTP edge (webhook ingest, health).
- `test/` — unit, contract, and an end-to-end pipeline test.

The full spec, plan, data model, and interface contracts live in
[`.devcycle/features/001-issue-to-pr-agent/`](.devcycle/features/001-issue-to-pr-agent/).

## Setting it up (real deployment)

You run one small **control plane** (the webhook + PR logic) and pick **where
the agent runs**. The control plane is stateless enough to sit on a tiny box,
a Fly app, or your laptop behind a tunnel while testing.

### 1. Register your GitHub App and connect a model credential
`npx quellbot init` walks you through it: it registers a GitHub App under your
account (permissions/events baked in), generates the webhook secret, and asks
for your Claude credential — a subscription **OAuth token** (`claude
setup-token`, recommended: flat-rate, predictable) or an **API key**. These
land in your `.env`; quellbot never stores them anywhere else.

### 2. Choose a runner (this is the main decision)

| | **Fly** (`RUNNER_BACKEND=fly-machines`) | **SSH** (`RUNNER_BACKEND=ssh`) |
|---|---|---|
| Where the fix runs | A throwaway Fly Machine, created per issue and destroyed after (~1 min) | A host **you** already own (VPS, home server) |
| You provide | A **Fly API token** | **host + user + SSH key**; `git` and `claude` installed on it |
| Best when | You don't want to run a box | You already have one / want full control / no extra vendor |
| Isolation | Fresh microVM every run | Your host (reused) |

Both run the identical flow: clone with a short-lived installation token → run
the **real Claude Code CLI** → push a bot branch → the control plane
policy-gates it and opens the PR. The model credential is injected server-side
via the gateway for API keys; for a subscription token in self-host mode it is
passed to the runner (your own infra).

- **Fly**: `./scripts/fly-deploy.sh` builds and pushes the sandbox image and
  creates the sandbox app; then set `FLY_API_TOKEN`, `FLY_SANDBOX_APP`,
  `SANDBOX_IMAGE_DIGEST` in `.env`.
- **SSH**: set `SSH_HOST`, `SSH_USER`, `SSH_KEY_PATH` (a deploy key). Make sure
  `git` and `claude` are installed on the host (`npm i -g @anthropic-ai/claude-code`).

### 3. Install the App on your repos and go
Install the App on the repositories you want, then open an issue whose title
starts with `fix:` (or add the `fix-me` label). A bot PR appears in about a
minute. Per-repo behavior is tuned in `.github/quellbot.yml`.

> `local-claude` is a dev-only backend that runs the agent on the control-plane
> host itself. Use it for hacking on quellbot, not for real deployments.

## Roadmap

- **Persistence**: swap the in-memory `RunStore`/`GatewayTokenStore` for
  Postgres (the in-memory adapters are the reference semantics).
- **Stricter isolation**: keep the model credential in the gateway for the Fly
  path too (needs the gateway publicly reachable), and gate-before-push via a
  returned bundle rather than a quarantine branch.
- **Surface verification + cost** from remote runs, and map budget/rate/
  credential aborts to their own terminal states.
- **`quellbot init`** interactive CLI to automate steps 1–2 end to end.

## License

MIT. See [LICENSE](LICENSE).
