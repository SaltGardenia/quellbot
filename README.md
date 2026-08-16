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

## Roadmap

The MVP core is done and green. To reach a live run on a real repo, implement
these adapters (each is a single file against an existing port):

1. **Postgres `RunStore` + `GatewayTokenStore`** — the in-memory adapters in
   `src/adapters/memory/` are the reference semantics (delivery dedup, active-run
   uniqueness, state-guarded transitions, atomic debit). Port them to SQL.
2. **Octokit `GitHubClient`** — installation tokens, issue/config reads, comment
   upserts, branch push from a git bundle, PR open.
3. **`RunnerBackend`** — `local-docker` first (a container running the Claude
   Agent SDK against the gateway, egress-locked), then `fly-machines`.
4. **Model gateway HTTP route** — wrap `src/gateway/meter.ts` in a passthrough to
   the Anthropic Messages API, swapping in the deployment credential.
5. **Setup CLI** (`npx quellbot init`) and deploy recipes.

## License

MIT. See [LICENSE](LICENSE).
