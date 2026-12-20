# 0002. Two runtime dependencies: `postgres` and `yaml`

**Status:** Accepted

## Context

quellbot holds a GitHub App's private key and runs an agent with access to people's repositories. Every runtime dependency is code that runs with those secrets in reach, and a supply-chain compromise of any one of them is a compromise of every instance. The first design listed Octokit, a webhook library, a job queue, a schema library and a logger. Node's standard library has since grown to cover most of that: HTTP, a test runner, crypto, `fetch`, and running TypeScript directly.

## Decision

The runtime depends on `postgres` (the database driver) and `yaml` (to parse `quellbot.yml`), and nothing else. Everything else is the standard library or a small module of our own:

| Need | What we use |
| --- | --- |
| HTTP server | `node:http` ([0001](/contribute/decisions/0001-node-http)) |
| GitHub API and App JWTs | `RestGitHubClient` and `app-auth.ts` in `src/adapters/github/`, on `fetch` and `node:crypto` |
| Config validation | `src/config/schema.ts`, mirrored by hand in the JSON Schema |
| Encryption, HMAC, tokens | `node:crypto` |
| Logging with redaction | `src/shared/log.ts` |
| Tests | `node:test` and `node:assert/strict` |
| TypeScript | Node strips the types; no build step |

Dev tools (TypeScript for the type check, Biome, VitePress, Mermaid) are not shipped to a server.

## Consequences

- The audit surface of a deployment is our code, two libraries and Node.
- `pnpm install` for production is fast, and there is no build output to get out of step with the source.
- We maintain small pieces ourselves, such as the GitHub client and the schema validator, and keep each one tested.
- The JSON Schema and `schema.ts` must be kept in step by hand; a test fails when they drift.
- Adding a dependency needs a maintainer's agreement first, with the reason written in an issue.

## Alternatives considered

- **Octokit.** Complete and official, but a large dependency tree for the few dozen endpoints we call.
- **Zod or another schema library.** Pleasant to write, but one more dependency for one file's worth of validation.
- **A job queue such as Graphile Worker.** Not needed: work runs in the background of one process, every run's state is in Postgres, and a restart ends interrupted runs cleanly at boot.
- **A logging library.** Our logger is about a hundred lines and redacts secrets on every line, which is the part that matters.
