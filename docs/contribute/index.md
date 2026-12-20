# Development setup

quellbot is plain TypeScript that Node runs directly, with no build step, two runtime dependencies and a test suite that needs no external services. This page gets a working checkout on your machine, runs everything CI runs, and starts a local server you can send a signed webhook to. Every command on it was run against the current code.

## What you need

| Tool | Version | Needed for |
| --- | --- | --- |
| **Node** | 24 (`.nvmrc`); any Node from 22.18 runs the code | Everything. Node strips the types itself, so there is no build step and no flag. |
| **pnpm** | the version in `package.json`, through Corepack | Installing the dev tools. The lockfile is `pnpm-lock.yaml`. |
| **git** and a GitHub account | | Cloning, and opening pull requests from your fork. |
| **Docker** | optional | The Postgres integration test, a local database, and the Docker runner. |

The runtime dependencies are `postgres` and `yaml`. Everything else in `package.json` is a dev tool: TypeScript for the type check, Biome for lint and formatting, VitePress and Mermaid for these docs.

## Get the code

Fork the repository on GitHub, then:

```sh
git clone https://github.com/<you>/quellbot.git
cd quellbot
git remote add upstream https://github.com/abdulmunimjemal/quellbot.git
corepack enable
pnpm install
```

If your system Node is older than 22.18, run any command through Node 24 without installing it, for example `npx -y node@24 --test`.

## Run the checks

These are the commands CI runs on every pull request (`.github/workflows/ci.yml`). Run them before you push.

```sh
pnpm test         # node --test: the whole suite, no services needed
pnpm check        # tsc --noEmit: the type check
pnpm lint         # biome check: lint rules and formatting
pnpm docs:build   # builds this site and fails on any broken link
```

A clean run of `pnpm test` ends like this (the counts grow with the code):

```text
ℹ tests 615
ℹ pass 604
ℹ fail 0
ℹ skipped 11
```

The skipped tests are the Postgres integration tests, which need a database, and a few that need `bash` and `jq` on the path. To run one file, name it: `node --test test/policy.test.ts`. `pnpm test:watch` reruns on every save.

`pnpm format` rewrites the files Biome would reformat. Whatever `pnpm lint` reports after that needs a change by hand.

## Run the server locally

`pnpm dev` starts the control plane with `NODE_ENV=development`, which lets it boot without the settings a real deployment must provide: development values stand in for the webhook secret and the encryption key, and with no `DATABASE_URL` everything is kept in memory until the process stops.

```sh
pnpm dev
```

```text
warn [boot] NODE_ENV=development: GITHUB_WEBHOOK_SECRET and SECRET_KEY use development values; never expose this server
[boot] persistence: in-memory (set DATABASE_URL to persist)
[boot] alert email: off (set SMTP_HOST or RESEND_API_KEY to send alert mail)
[boot] runner: fly-machines
[boot] model credential: UNSET (runs will be refused)
error [access] could not read the GitHub App owner, so no account is served until it can be err="no GitHub App is configured"
[boot] quellbot dev listening on :8788 (app=unset, runner=fly-machines)
[boot] point GitHub (or a smee tunnel) at POST /webhooks/github
```

The `[access]` error is expected without a GitHub App. In another terminal, check it answers and send it a signed webhook:

```sh [send-webhook.sh]
curl localhost:8788/healthz

BODY='{"action":"opened","issue":{"title":"fix: boom","body":null}}'
SIG="sha256=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac dev-webhook-secret | sed 's/^.*= //')"

# signed: accepted as a slug trigger
curl -X POST localhost:8788/webhooks/github \
  -H "x-github-event: issues" -H "x-github-delivery: d-1" \
  -H "x-hub-signature-256: $SIG" -d "$BODY"

# the same delivery id again: a replay, so nothing starts
curl -X POST localhost:8788/webhooks/github \
  -H "x-github-event: issues" -H "x-github-delivery: d-1" \
  -H "x-hub-signature-256: $SIG" -d "$BODY"

# a forged signature: refused before anything parses the body
curl -X POST localhost:8788/webhooks/github \
  -H "x-github-event: issues" -H "x-github-delivery: d-2" \
  -H "x-hub-signature-256: sha256=00" -d "$BODY"
```

```text
{"ok":true,"service":"quellbot","version":"dev","db":true,"appConfigured":false,"credential":false}
{"status":"accepted_for_processing","source":"slug_pattern"}
{"status":"duplicate_delivery"}
{"error":"bad_signature"}
```

Those three answers are invariants 1 and 7 at work: the signature is checked first, and a replayed delivery starts nothing.

`pnpm doctor` checks the settings this server would run with, end to end, and prints a fix under every failure; see [Check a deployment](/deploy/doctor). `pnpm demo` walks one build through the whole pipeline with in-memory stores and fakes, and prints the trigger verdict, every state of the progress comment and the pull request body. It needs nothing at all.

### With a runner

A local server never runs model work itself. Plans, builds, reviews, CI triage and replies need a runner, exactly as in production:

- **The Docker runner** on your own machine: set `RUNNER_BACKEND=docker` and `RUNNER_CALLBACK_URL=http://host.docker.internal:8788`, so containers can reach the server. See [Docker](/deploy/docker).
- **A Fly.io runner**, which needs an `https` `PUBLIC_URL` the machines can call back to: a tunnel works.

Without one, those features are off and the log says why with a `features off: ... reason=...` line. To see real webhooks, create a test GitHub App (see [Create the GitHub App](/deploy/github-app)) and point its webhook at a tunnel to `POST /webhooks/github`.

## A local database

The unit tests use in-memory stores. For the Postgres integration test, or to run the server against a real database, start the Postgres in `docker-compose.yml`. It listens on port 5433, on loopback only, and needs a password in `.env`:

```sh
# once: give the bundled Postgres a password (it refuses to start without one)
echo "POSTGRES_PASSWORD=$(openssl rand -hex 16)" >> .env
docker compose up -d postgres
export DATABASE_URL="postgres://quellbot:$(grep '^POSTGRES_PASSWORD=' .env | cut -d= -f2)@localhost:5433/quellbot"
pnpm migrate
node --test test/pg.integration.test.ts
```

```text
migration applied: 0001_initial
migration applied: 0002_drop_hosted_account_state
...
ℹ tests 11
ℹ pass 11
```

If port 5433 is already taken on your machine, start a throwaway database on another port instead:

```sh
docker run --rm -d --name quellbot-pg -p 127.0.0.1:55432:5432 \
  -e POSTGRES_USER=quellbot -e POSTGRES_PASSWORD=quellbot -e POSTGRES_DB=quellbot \
  postgres:16-alpine
export DATABASE_URL=postgres://quellbot:quellbot@127.0.0.1:55432/quellbot
# ... run the commands above, then:
docker stop quellbot-pg
```

With `DATABASE_URL` set, `pnpm test` runs the integration tests too, which is what CI does.

## Work on the docs

The docs are a VitePress site in `docs/`, versioned with the code, so a change that alters behaviour updates its page in the same pull request.

```sh
pnpm docs:dev     # live preview at http://localhost:5173
```

Two pages are generated, and a test fails when either is stale:

| Page | Generated from | Regenerate with |
| --- | --- | --- |
| [quellbot.yml reference](/configure/quellbot-yml) | `src/config/schema.ts` and `docs/schemas/quellbot-config.schema.json` | `pnpm docs:config-reference` |
| [Environment reference](/configure/environment) | `src/config/settings.ts` | `pnpm docs:environment` |

Edit the sources, never the page. Both scripts take `--check` to fail instead of writing, which is how CI runs them.

Every guide ends with two boxes: how to check the steps worked, and what to do when they did not.

```md
::: check
Open the console. The repository shows a green **Connected** badge.
:::

::: trouble
**The repository is not listed.** The GitHub App is not installed on it.
Install the App on the repository, then reload the page.
:::
```

In a troubleshooting box, start each paragraph with the symptom in bold, then say how to fix it. Use Mermaid for a flow or a sequence, give code blocks a file name (```` ```yaml [.github/quellbot.yml] ````), and never use the em dash character.

### Screenshots and clips

The console screenshots and the feature clips are generated, never captured by hand, so they follow the code. Both need Google Chrome (set `CHROME` to its path if it is somewhere unusual) and `ffmpeg`, and write to `docs/public/media/`:

```sh
pnpm docs:media:console   # every console screen, light and dark, with numbered callouts
pnpm docs:media:clips     # the feature clips, as looping MP4s with a poster still
```

`docs:media:console` serves the real console from `src/console/` on a random local port, signed in to an invented organisation over in-memory stores, and draws the callouts into the page. `docs:media:clips` records the pages in `scripts/docs-media/clips/`: GitHub-like threads that use quellbot's real comment wording. Open one in a browser (`clips/pr-review.html?theme=light`) to watch it play, and pass a clip's name to either script to redo just that one. Pages use them through two components:

```md
<DocShot name="console/runs" alt="What the screenshot shows, in words" />
<DocClip name="pr-review" caption="What happens in the clip" />
```

When a console screen changes, rerun `pnpm docs:media:console` in the same pull request and check that the numbered list under its screenshot still matches the callouts.

## Your first pull request

```mermaid
flowchart LR
  i["Pick or open an issue"] --> b["Branch from main"]
  b --> c["Change, with a test"]
  c --> k["pnpm test, check,<br/>lint, docs:build"]
  k --> p["Push to your fork,<br/>open a pull request"]
  p --> r["quellbot reviews it,<br/>then a maintainer"]
  r --> s["Sign the CLA once"]
  class k accent
```

1. **Pick something.** Look for issues labelled `good first issue` or `help wanted`, or open one first for anything large.
2. **Branch** from an up-to-date `main`: `git fetch upstream && git switch -c fix-empty-csv upstream/main`.
3. **Change one thing**, with a test that fails without it. Keep the diff to what the change needs.
4. **Run the checks** above.
5. **Commit** in the conventional style the history uses: `fix(review): keep inline comments on renamed files`.
6. **Open the pull request** against `main`, fill in the template, and say which [invariant](/understand/security) your change comes near, if any.
7. quellbot reviews it within minutes, and again after each push. A maintainer reviews it too. Sign the [CLA](https://github.com/abdulmunimjemal/quellbot/blob/main/CLA.md) when the bot asks.

[CONTRIBUTING.md](https://github.com/abdulmunimjemal/quellbot/blob/main/CONTRIBUTING.md) has the full rules, and [AGENTS.md](https://github.com/abdulmunimjemal/quellbot/blob/main/AGENTS.md) the same rules for coding agents.

::: check
`pnpm test`, `pnpm check`, `pnpm lint` and `pnpm docs:build` all finish without an error, and `pnpm dev` answers `curl localhost:8788/healthz` with `"ok":true`.
:::

::: trouble
**`Unknown file extension ".ts"`, or a syntax error on a type annotation.** Your Node is older than 22.18. Switch to Node 24, or run the command through `npx -y node@24`.

**pnpm refuses to run, or asks to switch versions.** Run `corepack enable` so the pnpm version named in `package.json` is used.

**`pnpm lint` reports formatting.** Run `pnpm format`, then fix whatever lint findings remain.

**`pnpm docs:build` reports a dead link.** The build names the page with the broken link; fix the link or create the page.

**A test fails with "is stale".** You changed the config schema or a setting without regenerating its page. Run `pnpm docs:config-reference` or `pnpm docs:environment` and commit the result.

**`docker compose up` fails with "port is already allocated".** Something else uses port 5433. Use the throwaway database on another port, above.

**`pnpm dev` exits with "quellbot cannot start".** `NODE_ENV` is not `development` in that shell, or a `.env` file in the checkout sets a value that does not parse. The log lists every problem.
:::
