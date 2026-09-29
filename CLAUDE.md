# quellbot

An AI dev teammate that runs as a GitHub App. A trigger on an issue starts an
agent that fixes it and opens a PR; PRs get reviewed, failed CI gets triaged,
and @-mentions get answered. It never merges and never touches default branches
or workflows.

quellbot is **free, self-hosted, open-source software** (AGPL-3.0, see
LICENSE and TRADEMARKS.md). A team runs its own instance for its own GitHub
organisation; there is no hosted service and no payments. Agent compute runs in
throwaway sandboxes on Fly.io (recommended) or Docker, never inside the control
plane. Docs, UI copy and comments should describe the self-hosted product.

## Ground rules

- The **constitution** at `.devcycle/constitution.md` (v1.2.0) governs all
  design and code decisions. Security Invariants 1–9 are release gates.
- Planning artifacts live in `.devcycle/features/NNN-name/`: `spec.md` (what),
  `plan.md` (architecture), `research.md` (decisions), `data-model.md`,
  `contracts/`, `tasks.md` (order). Read plan.md and research.md before
  proposing structural changes; contracts are the source of truth for
  interfaces.
- No em dashes in prose. No AI/Claude attribution in commits.
- Update the docs, landing page, and in-app help in the **same** change as any
  user-facing behavior change.

## Technology context

Dependencies are deliberately near-zero. Before reaching for a library, check
whether the standard library or an existing helper already covers it.

- **TypeScript / Node 22–24 LTS, ESM**, executed natively via
  `--experimental-transform-types`. There is no build step.
- **Runtime dependencies: `postgres` and `yaml`. That is the whole list.**
- `node:http` — the control plane: webhook ingest, SSR dashboard, model gateway.
  Not Hono, not Express.
- `node:test` + `node:assert/strict` — the test suite. Not Vitest.
- `node:crypto` — JWTs, HMAC cookies, credential encryption. Not libsodium.
- Hand-written GitHub REST client (`RestGitHubClient`) and App JWT minting. Not
  Octokit.
- A dependency-free config schema (`src/config/schema.ts`), mirrored by hand
  into `docs/schemas/quellbot-config.schema.json`. Not Zod.
- Claude Code CLI and OpenAI Codex CLI are the two **lanes**, spawned as child
  processes inside the runner machine. Not the Agent SDK.
- PostgreSQL 16+, all state. The schema is numbered migrations in
  `src/db/migrations/` (`0001_initial.sql`, then `0002_...`), applied once each
  by `src/db/migrate.ts` at boot and by `pnpm migrate`. Never edit an applied
  migration; add the next number. A failed migration stops the server.
- Fly Machines API (`api.machines.dev/v1`) — ephemeral `auto_destroy` runners.

## Layout

- `src/server/` — HTTP entry (`main.ts`), dashboard, webhook, runner callbacks.
- `src/orchestrator/` — the fix/build run flow.
- `src/adapters/runner/` — Fly machine runners (fix + prompt), SSH, local.
- `src/tenant/` — accounts, repo settings, credentials, codex token refresh.
- `src/shared/` — lane runners, model lists, review prompts, crypto, redaction.
- `prompts/`: every model prompt as a Markdown file, rendered by `src/prompts/`
  (see `prompts/README.md`). Never write a prompt inline in code.
- `packages/connect/` — the `quellbot-connect` npm CLI users run to connect.

## Invariants to never break in code

1. Webhook handlers verify the signature before any side effect or GitHub call.
2. Only an actor with write/maintain/admin permission can trigger a run.
3. A runner carries only the user's **own** credential, on the user's **own**
   infra, plus a short-lived scoped clone token, with deny-by-default egress.
4. All pushes go through the policy gate; hard-deny paths are not configurable.
5. Budget: the per-run bound is a hard stop; the monthly cap is a soft stop that
   holds new work of every kind (fix, build, review, CI triage, reply).
6. Never push to a default branch, never merge, never edit `.github/workflows/**`.
7. Replayed webhook deliveries produce exactly one run.
8. **The control plane runs no model or CLI compute.** If no runner resolves,
   the feature is off for that account. Never add an in-process fallback.
9. Everything the agent produces is untrusted data until validated and gated.

## Testing

```bash
pnpm test       # node --test, no external services
pnpm check      # tsc --noEmit
```

Tests assert **behavior**, never internals. Prefer extracting a shared helper
over repeating a block in two places.
