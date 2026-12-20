# Quickstart in 15 minutes

This guide takes you from nothing to a first review by quellbot on a test repository in about 15 minutes, then to a first pull request it writes itself. You will start quellbot with Docker Compose on one machine, let it create its own GitHub App, connect a model credential, and open a pull request for it to review.

It is the shortest path, meant for trying quellbot out. When you are ready to run it for a team, follow [Deploy on Fly.io](/deploy/fly) instead: each run then gets its own throwaway VM rather than a container on your machine.

## What you will build

```mermaid
flowchart TB
  subgraph host["Your machine (Docker Compose)"]
    Q[quellbot server<br/>:8080]
    P[(Postgres)]
    R1[runner container<br/>one per run]
    Q --- P
    Q -- Docker socket --> R1
  end
  T[https tunnel<br/>or your domain] --> Q
  GH[GitHub] -- webhooks --> T
  You((You)) -- console --> T
  R1 -- your model credential --> M[Claude or OpenAI]
```

- **quellbot server**: receives GitHub's webhooks, serves the console, and orchestrates runs. It never runs a model itself.
- **Postgres**: everything quellbot remembers.
- **Runner containers**: one throwaway container per run, started from the sandbox image through the Docker socket, deleted when the run ends.
- **A public https address**: GitHub has to reach the server. On a laptop, the optional tunnel gives you one without an account; on a server, use your own domain.

## Before you start

| You need | Notes |
| --- | --- |
| Docker with Compose 2.24 or newer | Docker Desktop on macOS or Windows, or Docker Engine on Linux. `docker compose version` prints the version. |
| About 3 GB of disk | Most of it is the sandbox image, which carries Node, git and both agent CLIs. It is a 356 MB download (version 0.11.0) that takes more space once unpacked. |
| Memory for one run | Each run may use up to 1 CPU and 1 GB of memory, on top of the server and Postgres. We have not measured a minimum for the whole machine yet. |
| A GitHub account | The App is created on it, and installed on a test repository you own. |
| A throwaway test repository | Public or private, under the **same account**. Anything small with a bug to fix works. |
| A model credential | A Claude subscription (with Claude Code) or an Anthropic API key; or a ChatGPT subscription or an OpenAI API key. |

::: warning Use a machine that does nothing else
The server starts runner containers through the Docker socket, and access to that socket is root on the machine. For a trial on your laptop that is a known, local risk; for anything longer, read [the Docker security notes](/deploy/docker#security-read-this-before-you-choose-it) first.
:::

## 1. Get the code and the settings file (2 minutes)

::: tip A script can do steps 1 and 3 for you
After `git clone` and `cd quellbot`, run `./scripts/setup.sh`, followed by your `https` address if you have a domain. It checks Docker, writes `.env` with fresh secrets, picks the right sandbox image for your machine, and prints the commands to run next. It never changes a `.env` you already have, never prints a secret and starts nothing. The steps by hand are below.
:::

```sh
git clone https://github.com/abdulmunimjemal/quellbot.git
cd quellbot
cp deploy/compose.env.example .env
chmod 600 .env
```

Fill in the two secrets with fresh random values:

```sh
sed -i.bak "s/^SECRET_KEY=$/SECRET_KEY=$(openssl rand -hex 32)/" .env
sed -i.bak "s/^POSTGRES_PASSWORD=$/POSTGRES_PASSWORD=$(openssl rand -hex 24)/" .env
rm .env.bak
```

`SECRET_KEY` encrypts every credential quellbot stores. Keep a copy somewhere safe; a different value later makes them all unreadable.

On **Linux**, also tell Compose which group owns the Docker socket:

```sh
echo "DOCKER_GID=$(stat -c %g /var/run/docker.sock)" >> .env
```

## 2. Give it a public https address (2 minutes)

GitHub delivers webhooks to an address it can reach. Pick one:

::: code-group

```sh [Laptop: a quick tunnel]
# A free Cloudflare quick tunnel: no account, a random https address.
docker compose --profile tunnel up -d tunnel
docker compose logs tunnel 2>&1 | grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' | head -1
# Nothing printed? The tunnel needs a few seconds. Run the last line again.
```

```sh [Server: your own domain]
# DNS for quellbot.example.com points at this machine, ports 80 and 443 open.
echo "DOMAIN=quellbot.example.com" >> .env
# Caddy starts with the stack in step 4 and fetches a certificate.
```

:::

`.env` already has a `PUBLIC_URL` line with an example address. Replace the address with yours, with no trailing slash:

```ini [.env]
PUBLIC_URL=https://example-words-here.trycloudflare.com
```

::: tip The tunnel address changes when the tunnel restarts
A quick tunnel is perfect for a trial, and wrong for a team: if the `tunnel` container restarts, its address changes and the App's URLs go stale. For anything lasting, use a domain (see [Domains and HTTPS](/deploy/domains)).
:::

## 3. Fetch the sandbox image (3 minutes, in the background)

Runs start from this image. The server uses the one published for its own release, tagged `v` plus the `version` in `package.json`, so the server and its runners always match. Get it now, so the first run does not wait for it:

::: code-group

```sh [Intel or AMD machine]
VERSION="v$(sed -n 's/^  "version": "\(.*\)",$/\1/p' package.json)"   # the release you checked out
docker pull "ghcr.io/abdulmunimjemal/quellbot-sandbox:$VERSION"
```

```sh [Apple Silicon Mac or ARM server]
# The images published so far, up to v0.11.0, are for Intel and AMD only, and
# a pull fails with "no matching manifest". Build the same image here instead:
docker build -t quellbot-sandbox:local sandbox
echo "SANDBOX_IMAGE=quellbot-sandbox:local" >> .env
```

:::

You can open a second terminal in the same folder and go on while this runs.

## 4. Start quellbot (2 minutes)

::: code-group

```sh [Laptop: with the tunnel]
VERSION="v$(sed -n 's/^  "version": "\(.*\)",$/\1/p' package.json)"
APP_VERSION="$VERSION" docker compose up -d --build
```

```sh [Server: with your domain]
VERSION="v$(sed -n 's/^  "version": "\(.*\)",$/\1/p' package.json)"
APP_VERSION="$VERSION" docker compose --profile https up -d --build
```

:::

The first build installs the server's two runtime dependencies. When it is done:

```sh
docker compose ps
```

```text
NAME                  SERVICE    STATUS
quellbot-postgres-1   postgres   Up 40 seconds (healthy)
quellbot-quellbot-1   quellbot   Up 30 seconds (healthy)
quellbot-tunnel-1     tunnel     Up 3 minutes
```

The server starts in setup mode, because no App exists yet, and its log says where to go:

```sh
docker compose logs quellbot | head -20
```

```text
warn [boot] no GitHub App is configured yet: open https://example-words-here.trycloudflare.com/setup/github-app to create one, then set the values it shows
[boot] migration applied: 0001_initial
[boot] migration applied: 0002_drop_hosted_account_state
[boot] migration applied: 0003_drop_lifecycle_email_columns
[boot] migration applied: 0004_installation_accounts
[boot] migration applied: 0005_drop_gateway_leftovers
[boot] migration applied: 0006_prompt_stamp
[boot] migrations: applied 6
[boot] persistence: postgres
[boot] alert email: off (set SMTP_HOST or RESEND_API_KEY to send alert mail)
[boot] runner: docker
[boot] docker runner: image ghcr.io/abdulmunimjemal/quellbot-sandbox:v0.11.0, network quellbot-runners, 1 CPU, 1024 MB, callbacks to http://quellbot:8080
[boot] model credential: UNSET (runs will be refused)
[boot] quellbot v0.11.0 listening on :8080 (app=unset, runner=docker)
```

## 5. Create the GitHub App (3 minutes)

Open your `PUBLIC_URL` in a browser. With no App configured, it shows the setup page:

![The first-boot setup page, here filled in for an organisation called acme](/screenshots/setup-github-app.png)

The picture shows an App for an organisation called `acme`. For this trial, yours is simpler:

1. Leave **Owner** empty, so the App is created on your own account (the one that owns the test repository).
2. Check that **Where GitHub will call** shows your `PUBLIC_URL`.
3. Press **Create the App on GitHub**, then **Create GitHub App** on GitHub's page.
4. Back on your server, copy the block under **Docker Compose or pnpm dev** and paste it at the end of `.env`.
5. Restart so the server reads it:

   ```sh
   docker compose up -d
   ```

6. Press **Install the App** on the same page, choose **Only select repositories**, and pick your test repository.

The [GitHub App guide](/deploy/github-app) explains every permission it asks for, and why the server shows the credentials instead of storing them.

## 6. Check the deployment (1 minute)

```sh
docker compose exec quellbot node src/cli/quellbot.ts doctor
```

Everything should pass, except **Any model** (you connect one next) and possibly **Recent deliveries** (nothing has happened yet). Fix any **FAIL** before you go on; each one says how. See [Check a deployment](/deploy/doctor).

Before step 5 the same command looks like this: the database and the Docker runner already pass, and the App settings fail with a pointer to the setup page.

![quellbot doctor on first boot, before the GitHub App exists](/screenshots/doctor-first-boot.png)

## 7. Sign in and connect a model (2 minutes)

Open `PUBLIC_URL` again and press **Continue with GitHub**. Your account opens on **Get started**, which walks you through what is left.

Connect a model on **Connections**. The quickest way for each credential:

::: code-group

```sh [Claude subscription]
# The console's Connect Claude button prints this command with a fresh code.
npx quellbot-connect claude ABCD-2345 --host https://<your-public-url>
```

```sh [ChatGPT subscription]
npx quellbot-connect codex ABCD-2345 --host https://<your-public-url>
```

```text [API key]
Connections, Claude (or Codex), "Paste a token or API key instead":
paste the key and press Verify & save.
```

:::

Each guide under [Connect a model](/connect/claude-subscription) covers its credential in detail. The **Runner** step is already done: with Docker Compose the server's own Docker runner serves every account.

## 8. Your first review (2 minutes)

quellbot reviews every pull request a person opens, so open one by hand. In the test repository on GitHub, edit any code file, choose **Create a new branch for this commit and start a pull request**, and create the pull request. Do not make it a draft.

1. Within seconds, a comment appears on the pull request with the steps of the review.
2. A minute or two later, the same comment becomes the summary, and any findings appear on the lines they are about.

A small, clean change can get an approval with no findings. To see a finding, put a real mistake in the change, such as a query built from user input.

If the comment says the review failed, follow [Troubleshooting](/help/troubleshooting#no-review-appeared).

## 9. Your first pull request from an issue (about 3 minutes)

In the test repository, open a new issue whose title starts with `quell:`:

```text
quell: the greet() function crashes when the name is empty
```

Describe what "fixed" looks like in the body. Then watch:

```mermaid
sequenceDiagram
  autonumber
  actor You
  participant GH as GitHub
  participant Q as quellbot
  participant R as Runner container

  You->>GH: open "quell: ..." issue
  GH->>Q: webhook
  Q->>GH: 👀 reaction
  Q->>R: planning run
  R-->>Q: plan
  Q->>GH: plan comment
  Q->>R: build run
  R-->>Q: changed files
  Q->>Q: policy gate
  Q->>GH: push quellbot/ branch, open PR
  Q->>GH: link the PR on the issue
```

1. Within seconds, a 👀 reaction and a progress comment appear on the issue.
2. A minute or two later, the plan is posted as a comment.
3. A few minutes after that, a pull request from a `quellbot/` branch appears, linked from the issue. Review it like any other.

While a run is in progress, `docker ps --filter label=dev.quellbot.runner` shows its container; it disappears when the run ends.

To bring in teammates, see [Manage your team](/deploy/team).

quellbot keeps reviewing every pull request in the repository, triages failed CI and answers `@<your-app-slug>` mentions. See [Use it](/use/plan-and-build).

::: check
1. `docker compose ps` shows `postgres` and `quellbot` as **healthy**.
2. `quellbot doctor` ends with `0 failed`.
3. The console's **Get started** page has every step ticked.
4. Your own pull request has a review from quellbot.
5. The test issue has a plan comment and a linked pull request, and both runs are listed under **Runs** in the console.
:::

::: trouble
**The browser shows a Cloudflare error page.** The tunnel is up but the server is not (yet). `docker compose ps` should show `quellbot` as healthy; if it keeps restarting, `docker compose logs quellbot` says why.

**`docker compose up` fails with "env_file ... required".** Your Compose is older than 2.24. Update Docker, or create `.env` before the first `up` (step 1 does).

**The setup page does not appear; `/` goes to the sign-in page.** `.env` already has a `GITHUB_APP_ID`. Remove the App lines to start the setup again.

**The setup page shows `quellbot.example.com`, or says PUBLIC_URL is not https.** `.env` still has the example address, or the server started before you changed it. Put your own address in `PUBLIC_URL` (step 2) and run `docker compose up -d`. Do this before you create the App, because its webhook address is built from it.

**Signed in, but the console shows no account.** The instance serves the account that owns the App (or those in `ALLOWED_OWNERS`). Create the App on, and install it into, the account that owns the test repository, and sign in as that account; for an organisation, sign in as a member.

**Nothing happens on the issue.** Run the doctor: **Recent deliveries** says whether GitHub reached the server. The issue must be **new** (editing an old one does nothing), and you need write access to the repository.

**The plan never arrives, and the log says `cannot reach Docker`.** The server cannot use the Docker socket. On Linux set `DOCKER_GID` (step 1) and `docker compose up -d`.

**`no matching manifest for linux/arm64/v8`, or a run fails at once with an image error.** The published image does not support your machine's processor, or it is missing. Build it and set `SANDBOX_IMAGE` (step 3), then run `docker compose up -d`.

**More**: [Docker troubleshooting](/deploy/docker#troubleshooting-compose) and the [doctor's checks](/deploy/doctor).
:::

## Clean up

```sh
docker compose --profile tunnel --profile https down        # stop everything, keep the data
docker compose --profile tunnel --profile https down -v     # also delete the database
```

Then delete the App on GitHub under **Settings, Developer settings, GitHub Apps**, and revoke the model credential with its provider if it was only for this trial.
