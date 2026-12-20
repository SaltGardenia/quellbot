<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/public/logo.svg">
  <img src="docs/public/logo-light.svg" alt="" width="72" height="72">
</picture>

# quellbot

**An open-source AI teammate for GitHub. It reviews every pull request,<br>explains failed CI and turns issues into pull requests. It never merges.**

[![CI](https://github.com/abdulmunimjemal/quellbot/actions/workflows/ci.yml/badge.svg)](https://github.com/abdulmunimjemal/quellbot/actions/workflows/ci.yml)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue.svg)](LICENSE)
[![Node >= 22.18](https://img.shields.io/badge/node-%3E%3D22.18-339933?logo=nodedotjs&logoColor=white)](package.json)
[![Docs](https://img.shields.io/badge/docs-read%20them-informational)](#documentation)

[Quickstart](docs/start/quickstart.md) ·
[Deploy on Fly.io](docs/deploy/fly.md) ·
[Manage your team](docs/deploy/team.md) ·
[How it works](#how-it-works) ·
[Security](SECURITY.md) ·
[Roadmap](ROADMAP.md) ·
[Contributing](CONTRIBUTING.md)

</div>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/media/pr-review-dark.gif">
    <img src=".github/media/pr-review-light.gif" alt="A pull request opens. quellbot comments that it is reading the diff, then marks line 18 as a blocker, because an empty file would crash the import, and suggests a fix that can be committed from the page." width="760">
  </picture>
  <br>
  <sub>An example of a review. The repository and the people in it are made up.</sub>
</p>

quellbot is a GitHub App that your team runs itself. The work happens in a
throwaway sandbox on your own Fly.io account or Docker host, with your own
Claude or ChatGPT subscription or API key. Everything it does arrives as a
comment, a review or a pull request, and a person decides what to do with it.

**Review benchmark** (AACR-Bench v1, every tool on the same model)

| Tool | F1 | Precision | Recall | Pull requests tested |
| --- | --- | --- | --- | --- |
| quellbot | 27.1% | 44.2% | 19.5% | 20 |
| Open Code Review 1.3.1 | 25.1% | 33.9% | 20.0% | 200 |
| Claude Code 2.1.169 | 11.6% | 7.2% | 28.9% | 200 |

quellbot ran on a sample of 20 pull requests with our own judge, and the other
two are Alibaba's published results on all 200, so read this as a guide and not
a ranking. AACR-Bench has since moved to v2.1.
[The method and every run](docs/understand/benchmark.md).

> [!NOTE]
> quellbot is free and open source. There is no paid plan and no payment code:
> you pay only your own model and cloud bills. It is young and not yet at version 1.0, so expect changes. Read [the known limitations](SECURITY.md#known-limitations)
> before you point it at a repository with contributors you do not know.

## What it does

| | |
| --- | --- |
| **[PR review](docs/use/pr-review.md)** | Every pull request gets inline findings with committable suggestions, one summary kept up to date, and by default an Approve or Request changes verdict. |
| **[CI triage](docs/use/ci-triage.md)** | A failed GitHub Actions run gets a comment with what failed, the likely cause and one concrete thing to try. |
| **[Plan and build](docs/use/plan-and-build.md)** | A new issue titled `quell: ...` (or `/build` on any issue) gets a plan, then a pull request from a `quellbot/` branch. |
| **[Replies](docs/use/replies.md)** | Mention your App on a pull request (for example `@acme-quellbot`) and it answers in the thread, grounded in the diff. |
| **[Release notes](docs/use/release-notes.md)** | Publishing a release gets a drafted changelog, grouped and credited, as a comment you copy from. |
| **[Issue labels](docs/use/issue-labels.md)** | New issues get up to three triage labels. It only ever adds labels. |

Each repository tunes this in [`.github/quellbot.yml`](docs/configure/quellbot-yml.md),
and the [commands](docs/use/commands.md) (`/build`, `/review`, `/explain`, a
mention) work from any comment by someone with write access.

## How it is built

- **Your servers, your model account.** The control plane (a small Node server
  and Postgres) runs where you put it, and every model run happens in a
  throwaway Fly Machine or Docker container that is removed when the run ends.
  It uses your own [Claude subscription, ChatGPT subscription, or Anthropic or
  OpenAI API key](docs/connect/models.md), driving the real Claude Code and
  Codex CLIs. The control plane never runs a model itself.
- **It never merges.** quellbot never pushes to a default branch, never merges
  and never edits `.github/workflows/**`. The App does not even ask for the
  `workflows` permission.
- **A policy gate before any branch moves.** The runner holds a read-only token
  for one repository and cannot push. It hands its changed files back, and the
  control plane runs a deterministic gate (workflows, CODEOWNERS, submodules,
  secret-shaped strings, symlinks, oversized diffs) before it points a
  `quellbot/` branch at the change. A blocked change never reaches a branch.
- **Fenced prompts.** Every piece of text quellbot did not write itself (issue
  bodies, diffs, CI logs, even your `AGENTS.md`) reaches the model inside a
  fence with a fresh random id, labelled as data. That raises the bar for
  prompt injection; it does not make it impossible.
  See [prompt design](docs/understand/prompts.md).

[How quellbot compares](docs/start/compare.md) sets it next to PR-Agent, Kodus,
CodeRabbit and GitHub Copilot, and says when one of them is the better choice.

## Two ways to use it

| | Self-hosted | Hosted |
| --- | --- | --- |
| **Who runs the server** | You, on Fly.io or Docker | The maintainers, at [console.quellbot.dev](https://console.quellbot.dev) |
| **Who can use it** | Anyone, today | Invited GitHub accounts only, for now |
| **You bring** | A server, a database, and a Claude or OpenAI account | A Claude or OpenAI account, and a Fly.io account where the runs happen |
| **Price** | Free. You pay your own model and cloud bills | Free. You pay your own model and Fly.io bills |
| **The code** | This repository | The same code |
| **Best for** | Teams that want their data and keys on their own servers | Trying quellbot without running a server |

Hosted sign-up is not open to everyone yet. The server was built for one team,
and a shared one first needs limits that stop one account from using another
account's, or the project's, model credit and machines. Until then we add
accounts by hand: ask in [Discussions](https://github.com/abdulmunimjemal/quellbot/discussions)
with the name of your GitHub account or organisation.

## Quickstart

The shortest path is Docker Compose on one machine, about 15 minutes from
clone to a first review on a test repository. You need Docker with
Compose 2.24 or newer, a GitHub account and a model credential.

```sh
git clone https://github.com/abdulmunimjemal/quellbot.git
cd quellbot
cp deploy/compose.env.example .env && chmod 600 .env
sed -i.bak "s/^SECRET_KEY=$/SECRET_KEY=$(openssl rand -hex 32)/" .env
sed -i.bak "s/^POSTGRES_PASSWORD=$/POSTGRES_PASSWORD=$(openssl rand -hex 24)/" .env && rm .env.bak

# A public https address for GitHub to reach: a free Cloudflare quick tunnel.
docker compose --profile tunnel up -d tunnel
docker compose logs tunnel 2>&1 | grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' | head -1
# Nothing printed? Wait a few seconds and run the last line again.
# In .env, replace the example PUBLIC_URL with that address (on Linux, also set DOCKER_GID).

# The sandbox image of the release you checked out, which the server uses by default.
VERSION="v$(sed -n 's/^  "version": "\(.*\)",$/\1/p' package.json)"
docker pull "ghcr.io/abdulmunimjemal/quellbot-sandbox:$VERSION"
APP_VERSION="$VERSION" docker compose up -d --build
```

On an Apple Silicon Mac or an ARM server the pull fails up to v0.11.0, because
the image is for Intel and AMD only. Build it instead, before the last line:

```sh
docker build -t quellbot-sandbox:local sandbox
echo "SANDBOX_IMAGE=quellbot-sandbox:local" >> .env
```

Then open your `PUBLIC_URL`: the setup page creates the GitHub App, you paste
the values it shows into `.env` and run `docker compose up -d`, check
everything with
`docker compose exec quellbot node src/cli/quellbot.ts doctor`, sign in,
connect a model, and open a pull request.
**[The full quickstart](docs/start/quickstart.md)** walks through every step,
with what you should see and how to fix what goes wrong.

**For a team, deploy on Fly.io.** It is the recommended production path: the
server runs as one small always-on machine, and every run gets its own
Firecracker VM that is destroyed when the run ends, away from your server and
your database. Follow [Deploy on Fly.io](docs/deploy/fly.md). Docker Compose
stays a fine choice for a small team on a machine dedicated to it; see
[Deploy with Docker](docs/deploy/docker.md).

## How it works

```mermaid
flowchart TB
  gh["GitHub<br/>issues, PRs, checks"]
  cp["Control plane<br/>webhooks, console, policy gate"]
  db[("Postgres")]
  rn["Runner<br/>Fly Machine or Docker container,<br/>one per run"]
  ai["Claude or OpenAI<br/>your credential"]

  gh -- signed webhooks --> cp
  cp --- db
  cp -- starts a run --> rn
  rn -- prompt --> ai
  rn -- answer or changed files --> cp
  cp -- gated branch, PR, review, comment --> gh
```

GitHub sends a signed webhook. The control plane checks the signature and the
sender's permission, starts a runner, and hands it the task. The runner runs
the agent with your credential and returns an answer or the files it changed.
Only the control plane writes to GitHub, and a code change goes through the
policy gate first. [Architecture](docs/understand/architecture.md) covers the
runner protocol in detail.

## Security

The design rests on nine invariants that are release gates, listed in
[SECURITY.md](SECURITY.md): signed webhooks, write access to trigger, a
read-only token for the runner, a policy gate before every push, budgets, no
merges, replay protection, no model compute on the control plane, and agent
output treated as untrusted. The [security model](docs/understand/security.md)
explains them.

Be clear about the gaps today:

- **Runner egress is deny-by-default, by host name.** A runner reaches only
  its model provider, quellbot's own callback URL, `github.com` while it
  clones, and for builds the package registries you allow; the agent runs
  unprivileged and cannot undo that. An allowed host can still carry data to
  an attacker's account on the same service, so enable quellbot on
  repositories whose issue and pull request authors you trust, and prefer a
  credential with a spend limit you can rotate. See
  [Runner egress](docs/understand/security.md#runner-egress).
- **The Docker runner shares a kernel with its host**, and the server's access
  to the Docker socket is root on that machine. Read
  [the Docker security notes](docs/deploy/docker.md#security-read-this-before-you-choose-it)
  before you choose it.

Report a vulnerability privately through
[GitHub's form](https://github.com/abdulmunimjemal/quellbot/security/advisories/new),
never in a public issue.

## Documentation

Read them at [quellbot.dev/docs](https://quellbot.dev/docs), or here in
[`docs/`](docs/), versioned with the code. `pnpm docs:dev` serves them locally.

| Section | Start here |
| --- | --- |
| Get started | [What is quellbot?](docs/start/index.md), [Quickstart in 15 minutes](docs/start/quickstart.md), [How it compares](docs/start/compare.md) |
| Deploy | [GitHub App](docs/deploy/github-app.md), [Fly.io](docs/deploy/fly.md), [Docker](docs/deploy/docker.md), [Manage your team](docs/deploy/team.md), [Check a deployment](docs/deploy/doctor.md), [Upgrading](docs/deploy/upgrading.md), [Backups](docs/deploy/backups.md) |
| Connect a model | [Claude subscription](docs/connect/claude-subscription.md), [ChatGPT subscription](docs/connect/chatgpt-subscription.md), [Anthropic API key](docs/connect/anthropic-api-key.md), [OpenAI API key](docs/connect/openai-api-key.md), [Models and effort](docs/connect/models.md) |
| Use it | [Commands](docs/use/commands.md), [Budgets and alerts](docs/use/budgets.md), [The console](docs/use/console.md) |
| Configure | [`quellbot.yml` reference](docs/configure/quellbot-yml.md), [Environment reference](docs/configure/environment.md) |
| Understand it | [Architecture](docs/understand/architecture.md), [Prompt design](docs/understand/prompts.md), [Review benchmark](docs/understand/benchmark.md) |

## Development

You need Node 22.18 or newer (CI uses 24, see `.nvmrc`) and pnpm. Node runs
the TypeScript directly, with no build step, and the runtime depends on
`postgres` and `yaml` only.

```sh
corepack enable
pnpm install
pnpm test        # the full suite, no external services
pnpm check       # typecheck
pnpm lint        # Biome
pnpm demo        # the pipeline end to end, with in-memory stores
pnpm dev         # the server on :8788, with NODE_ENV=development
```

`pnpm dev` boots on development stand-ins, without a GitHub App, a database or
secrets. Started any other way, the server refuses to boot until every
required setting is present and valid, and lists every problem at once.

<details>
<summary>Send the dev server a signed test webhook</summary>

```sh
curl localhost:8788/healthz

# pnpm dev uses the development secret unless GITHUB_WEBHOOK_SECRET is set
BODY='{"action":"opened","issue":{"title":"fix: boom","body":null}}'
SIG="sha256=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac dev-webhook-secret | sed 's/^.*= //')"
curl -X POST localhost:8788/webhooks/github \
  -H "x-github-event: issues" -H "x-github-delivery: d-1" \
  -H "x-hub-signature-256: $SIG" -d "$BODY"
```

Send it twice to see the replay check (`duplicate_delivery`), or change the
signature to see the forged-signature path (`401`).

</details>

[CONTRIBUTING.md](CONTRIBUTING.md) covers the local database, the checks CI
runs and the layout of the code; [AGENTS.md](AGENTS.md) holds the same rules
for coding agents.

## Contributing and support

- **Contributions are welcome.** Start with [CONTRIBUTING.md](CONTRIBUTING.md).
  Keep each pull request to one concern, and open an issue first for anything
  large. quellbot reviews its own pull requests, and a maintainer reviews
  every one.
- **CLA.** On your first pull request a bot asks you to agree to the
  [Contributor License Agreement](CLA.md) with one comment. You keep the
  copyright in your work.
- **Code of Conduct.** Everyone taking part follows the
  [Contributor Covenant](CODE_OF_CONDUCT.md).
- **Questions** go to
  [GitHub Discussions](https://github.com/abdulmunimjemal/quellbot/discussions),
  and bugs to [the issue forms](https://github.com/abdulmunimjemal/quellbot/issues/new/choose).
  [SUPPORT.md](SUPPORT.md) says what to include. There is no paid support.

## License and trademarks

quellbot is free software under the
[GNU Affero General Public License v3.0](LICENSE). You may run it, study it,
change it and share it. If you run a modified version as a network service for
other people, the AGPL requires you to offer them its source code.

The name "quellbot" and its logos are not covered by the license. Running
quellbot, modified or not, inside your own organisation is always fine;
publishing a modified version or a hosted service under the quellbot name
needs permission. See the [trademark policy](TRADEMARKS.md).
