# quellbot

Open-source, self-hosted GitHub App platform: deployers run their own
instance (own App registration, own Fly API token or Docker host, own
Claude credential via env). A `fix:` slug on a new issue, a trigger label
(`fix-me`), or `/fix` command starts a Claude agent in a credential-free
sandbox that fixes the issue and opens a PR. Never merges, never touches
default branches or workflows. No hosted service, no credential custody.

## Ground rules

- The **constitution** at `.devcycle/constitution.md` (v1.1.0) governs all
  design and code decisions here. Security Invariants 1–7 are release gates;
  Principle VIII (Self-Host First) governs packaging and secrets.
- Planning artifacts live in `.devcycle/features/001-issue-to-pr-agent/`:
  `spec.md` (what), `plan.md` (architecture), `research.md` (decisions
  R1–R25), `data-model.md` (schema), `contracts/` (interfaces),
  `implementation-guide.md` (gates), `tasks.md` (order). Read plan.md and
  research.md before proposing structural changes; contracts are the source
  of truth for interfaces.
- No em dashes in prose. No AI/Claude attribution in commits.

## Technology Context

- TypeScript / Node 22 LTS, ESM, pnpm — single-language rule (Constitution VI)
- Hono — HTTP: webhook router, dashboard (SSR JSX), model gateway
- @octokit/app + @octokit/webhooks — GitHub App auth, tokens, event routing
- @anthropic-ai/claude-agent-sdk — agent loop inside the sandbox (pinned with CLI)
- PostgreSQL 16 (Neon prod / Docker dev) — all state; numbered SQL migrations
- Graphile Worker — job queue + cron, inside Postgres (no Redis)
- Zod — env, repo-config, and report validation (JSON Schemas published from it)
- libsodium — token hashing, constant-time compares, ops-cookie HMAC (no
  credential storage: deployment env secrets only, D7)
- pino — structured logs with secret redaction
- Vitest — unit/contract/integration/red-team suites
- Fly.io Machines + Tigris (S3 API) — prod sandbox runner + blob store, behind
  RunnerBackend/S3 interfaces (local-docker + MinIO for dev)

## Invariants to never break in code

1. No credential of any kind enters the sandbox (capability URLs + run token only).
2. All budget enforcement happens in the gateway via atomic debit.
3. All pushes go through the policy gate; hard-deny paths are not configurable.
4. Webhook handlers ack fast and enqueue; no GitHub API calls before verify.
5. Everything the agent produces is untrusted data until validated/gated.
