# Contributing to quellbot

Thank you for wanting to help. quellbot is a GitHub App that runs an AI agent
with write access to people's repositories, so a contribution here is judged on
two things: does it work, and does it keep every safety rule intact. This guide
tells you how to get a working checkout, what a good pull request looks like,
and which rules are not up for negotiation.

If you only have a question, ask it in
[Discussions](https://github.com/abdulmunimjemal/quellbot/discussions) instead
of opening an issue. If you found a security problem, do not open an issue at
all: follow [SECURITY.md](SECURITY.md).

Everyone taking part is expected to follow the
[Code of Conduct](CODE_OF_CONDUCT.md).

## Set up

You need:

- **Node 24** (`.nvmrc`). The code is TypeScript that Node runs directly by
  stripping the types, with no build step and no flag. Any Node from 22.18
  works; CI uses 24.
- **pnpm**, through Corepack. The lockfile is `pnpm-lock.yaml`.
- **Docker**, only if you want a local Postgres for the integration test or for
  running the server.

```sh
git clone https://github.com/<you>/quellbot.git
cd quellbot
corepack enable
pnpm install
```

If your system Node is older, run any command through Node 24 with
`npx -y node@24`, for example `npx -y node@24 --test`.

### A local database (optional)

The unit tests use in-memory stores and need no services. For the Postgres
integration test, or to run the server against a real database, start the
Postgres in `docker-compose.yml` (it listens on port 5433):

```sh
# once: give the bundled Postgres a password (it refuses to start without one)
echo "POSTGRES_PASSWORD=$(openssl rand -hex 16)" >> .env
docker compose up -d postgres
export DATABASE_URL="postgres://quellbot:$(grep '^POSTGRES_PASSWORD=' .env | cut -d= -f2)@localhost:5433/quellbot"
pnpm migrate
node --test test/pg.integration.test.ts
```

`pnpm demo` walks the whole pipeline with in-memory stores, and `pnpm dev`
starts the HTTP server on port 8788 with `NODE_ENV=development`, which lets it
boot without the settings a real deployment must provide. The README shows how to send it a signed
test webhook. A local server never runs agent work itself: plans, builds,
reviews, CI triage and replies need a runner, exactly as in production: a Fly.io
runner with an `https` `PUBLIC_URL` (a tunnel works), or the Docker runner on
your own machine (`RUNNER_BACKEND=docker` with
`RUNNER_CALLBACK_URL=http://host.docker.internal:8788`, see
[docs/deploy/docker.md](docs/deploy/docker.md)). Without one those features are
off and the log says why.

## Run the checks

These are the commands CI runs on every pull request. Run them before you push.

```sh
pnpm test         # the full test suite, no external services needed
pnpm check        # the TypeScript type check (tsc --noEmit)
pnpm lint         # Biome: lint rules and formatting
pnpm docs:build   # builds the docs site; fails on any broken internal link
```

`pnpm format` fixes formatting for you; the rest of what `pnpm lint` reports
needs a change by hand.

If you touched `src/config/schema.ts` or
`docs/schemas/quellbot-config.schema.json`, regenerate the configuration
reference too, or a test fails:

```sh
pnpm docs:config-reference
```

Every environment variable the server reads is defined once, in
`src/config/settings.ts`, with its default, whether it is required and how its
value is checked. If you add or change one, regenerate the environment
reference, or a test fails:

```sh
pnpm docs:environment
```

## What a good pull request looks like

**One concern per pull request.** A bug fix, a feature, a refactor and a typo
sweep are four pull requests. Small pull requests get reviewed quickly; mixed
ones sit. If you notice something unrelated while you work, open an issue for
it instead of folding it in.

**Talk first about anything large.** For a new feature, a new dependency, a
change to a security rule or a change to how runs work, open an issue or a
Discussion before writing the code, so nobody spends a weekend on something
that cannot be merged.

**Conventional commit messages.** Titles look like the history:

```
fix(review): keep inline comments on renamed files
feat(connect): accept a ChatGPT token from stdin
docs: explain the monthly cap
refactor: split the run lifecycle into smaller steps
chore: pin the sandbox image actions
```

Use the imperative mood, lower case after the colon, and a scope when one area
is clearly the subject. Pull requests are squash-merged, so the pull request
title becomes the commit on `main`; give it the same form.

**Tests for behaviour.** A bug fix comes with a test that fails without it. A
test asserts what the code does from the outside (the comment posted, the run
state, the HTTP response), never private details, so that a refactor does not
break it. [Testing](docs/contribute/testing.md) covers the in-memory fakes for
GitHub and the database. To test a feature, build its deps with
`featureWorld()` from `test/feature-world.ts` (in-memory stores, a
`FakeRepoGitHub`, scripted runners), call the feature with a webhook payload,
and assert what it posted and recorded.

**No new dependencies without a conversation.** The runtime depends on
`postgres` and `yaml` and nothing else, on purpose. Node's standard library
covers HTTP, tests, crypto and child processes. If you think a dependency is
worth it, say why in an issue first.

**Docs in the same pull request.** If your change alters anything a user sees
or configures (a comment quellbot posts, a console page, a `quellbot.yml` key,
an environment variable, a command), update the page in `docs/`, the README or
`.env.example` in the same pull request. A pull request that makes the docs
wrong is not finished.

**Sign the CLA once.** On your first pull request a bot asks you to agree to
the [Contributor License Agreement](CLA.md). You sign by posting the exact
comment it gives you on the pull request. You keep the copyright in your work;
the CLA lets the project keep licensing it. If a commit uses an email address
that is not linked to your GitHub account, the bot cannot match it: add the
address to your account and comment `recheck`.

## How quellbot reviews its own pull requests

The project runs its own quellbot instance on this repository, so every pull
request, including one from a fork, gets a review from quellbot itself a few
minutes after it is opened and again after each push. The review has a short
summary, inline findings on the diff (often with a suggestion you can commit
in one click), and a verdict: **Approve** when it found nothing blocking,
**Request changes** when it did.

You do not need to set anything up for this; it runs on the maintainers'
instance and credentials. Treat it like a careful first reviewer:

- Fix what is right and push. It re-reviews the new commits.
- If a finding is wrong, or it lacks context (for example, the fix belongs in a
  follow-up), reply on that thread and say why. A human maintainer reads the
  exchange.
- A maintainer still reviews every pull request, and nothing is merged while
  quellbot's latest review requests changes that nobody has answered.

Seeing how the review reads on your own change is also the quickest way to
find its rough edges. If it said something unhelpful, tell us in the pull
request: that is a bug report too.

## Where things live

A short map. The [code tour](docs/contribute/code-tour.md) walks through it in
more depth.

| Path | What it holds |
|---|---|
| `src/server/` | The composition root `main.ts` (read settings, open stores, wire everything, listen), and the console wiring. |
| `src/http/` | The HTTP server, its route table, and `routes/` for webhooks, runner callbacks, connect, health and the console. |
| `src/webhooks/` | Signature verification and every event routing decision, in `route.ts`. |
| `src/features/` | The work a webhook starts, one module each: `build/`, `review/`, `reply/`, `ci-triage/`, `release-notes/`, `issue-labels/`, plus `shared/` (webhook preamble, comment chrome, activity recording, alerts, the engine context). |
| `src/console/` | The console: a route table (`router.ts`), handlers in `routes/`, one view per page in `views/`, shared layout, components and formatting, and the stylesheet and script in `assets/`. |
| `src/orchestrator/` | Trigger evaluation, the fix run lifecycle, and boot-time cleanup of interrupted runs. |
| `src/domain/` | Pure logic with no I/O: the policy gate, glob matching, slugs, the run state machine. The safest place to start. |
| `src/ports/` | The interfaces features depend on: stores, GitHub, runners, mail. Features never import an adapter directly. |
| `src/adapters/` | Implementations of those interfaces: the GitHub REST client and the installation-client helper, Postgres and in-memory stores, the runners and runner selection, alert mail, and calls to the model and Fly APIs. |
| `src/lanes/` | The claude and codex lanes, and the model catalog, the one place model ids are named. |
| `src/shared/` | Small utilities: crypto, redaction, the logger, error types and cost math. |
| `src/config/` | The `quellbot.yml` schema and validation, deployment caps, and the server settings read from the environment (`server-env.ts`). |
| `src/tenant/` | Accounts, repository settings, stored credentials. |
| `src/db/` | The migration runner and the schema as numbered migrations in `src/db/migrations/`. |
| `prompts/` | Every prompt quellbot sends to a model, one Markdown file each, with shared partials in `prompts/_partials/`. |
| `sandbox/` | The runner image and its entrypoint, where the agent actually runs. |
| `packages/connect/` | The `quellbot-connect` CLI people use to connect credentials. |
| `test/` | The test suite, one file per area. |
| `docs/` | The documentation site (VitePress), versioned with the code. |

More for contributors:

- [Development setup](docs/contribute/index.md)
- [Code tour](docs/contribute/code-tour.md)
- [Testing](docs/contribute/testing.md)
- [Writing prompts](docs/contribute/prompts.md)
- [Design decisions](docs/contribute/decisions/index.md)
- [Releasing](docs/contribute/releasing.md)

## Security rules you must never break

quellbot's safety comes from rules the code enforces, not from the model
behaving well. A pull request that weakens any of these will not be merged,
however useful the rest of it is. [SECURITY.md](SECURITY.md) explains them in
more detail.

1. Webhook handlers verify the signature before any side effect or GitHub
   call.
2. Only someone with write, maintain or admin permission on the repository can
   trigger a run.
3. A runner carries only the user's own model credential, on the user's own
   infrastructure, plus a short-lived, read-only clone token for the one
   repository it works on. Egress is meant to be
   deny-by-default; that lockdown is not built yet (see
   [#127](https://github.com/abdulmunimjemal/quellbot/issues/127)), so never
   add anything that relies on the sandbox being offline.
4. Every push goes through the policy gate. The hard-deny paths (workflows,
   CODEOWNERS, submodules and the like) are not configurable. A runner cannot
   push: it hands its files back, and the control plane gates them before it
   moves any branch. Never give a runner a token that can write.
5. The per-run budget is a hard stop. The monthly cap is a soft stop that holds
   new work of every kind: plan, build, review, CI triage, reply, labels and
   release notes.
6. quellbot never pushes to a default branch, never merges, and never edits
   `.github/workflows/**`.
7. A replayed webhook delivery produces exactly one run.
8. The control plane runs no model or CLI compute. If no runner is available,
   the feature is off for that account. Never add an in-process fallback.
9. Everything the agent produces is untrusted data until it has been validated
   and gated.

If your change comes anywhere near one of these, say which one in the pull
request and point at the test that covers it.

## Changing a prompt

The instructions quellbot sends to the model decide how it behaves for every
team that runs it, so a prompt change is reviewed like a code change. Every
prompt is a Markdown file in `prompts/` (for example `prompts/review.md`), and
shared blocks such as the security clause live in `prompts/_partials/`. The
code renders them through `src/prompts/index.ts`; never write a prompt inline
in code.

- Keep the shared security clause. Text from issues, pull requests, diffs and
  CI logs is untrusted input, and the prompt must say so.
- Bump `version` in the frontmatter of every prompt whose rendered text
  changes, including through a partial it includes.
- Run `node --test test/prompts.test.ts`, then
  regenerate the snapshots with `UPDATE_PROMPT_SNAPSHOTS=1` set and commit the
  diff under `test/fixtures/prompts/`. Reviewers read that diff to see exactly
  what the model will now read.
- Change one prompt for one reason, and explain in the pull request what
  behaviour you saw before and what you expect after, with an example.

`prompts/README.md` is the full reference for the file format and the
partials, and [Writing prompts](docs/contribute/prompts.md) covers the rules.

## Changing the database schema

The schema is a series of numbered migrations in `src/db/migrations/`,
starting with `0001_initial.sql`. `src/db/migrate.ts` applies each one once,
in order, when the server boots and when you run `pnpm migrate`.

- A schema change is always a **new file with the next number**, for example
  `0002_add_run_labels.sql`. Never edit or rename an existing migration:
  deployments that already applied it will never see an edit, and the server
  refuses to start when a recorded migration name no longer matches a file.
- Each migration runs in its own transaction, and a failed one stops the
  server, so test it before you push.
- Keep migrations safe to run against a live database. People upgrade their
  own instances, so a migration must carry existing data forward.
- Run the Postgres integration test (see "A local database" above) against a
  database migrated from scratch.

## Licensing

quellbot is licensed under the [GNU AGPL v3.0](LICENSE). By contributing you
agree that your work is licensed the same way, under the terms of the
[CLA](CLA.md). The name and logo are covered by the
[trademark policy](TRADEMARKS.md).

Using an AI coding agent to help? Point it at [AGENTS.md](AGENTS.md); it holds
the same rules in the form agents read.
