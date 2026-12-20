# Deploy on Fly.io

Fly.io is the recommended way to run quellbot for a team. The server runs as one small always-on machine, and every run gets its own throwaway Fly Machine that is destroyed when the run ends: a separate VM with its own kernel, nowhere near your server or your database. You pay for run compute only while quellbot is working.

This guide takes you from an empty Fly account to a reviewed pull request, with the exact commands: the server app, the database, the secrets, the GitHub App, the runner, your own domain, and how to check each step.

## What you will build

```mermaid
flowchart TB
  GH[GitHub] -- webhooks --> S
  You((Team)) -- console --> S
  subgraph fly["Your Fly.io organisation"]
    S["quellbot app<br/>always on, shared-cpu-1x"]
    subgraph sb["sandbox app"]
      M1[run machine]
      M2[run machine]
    end
    S -- Machines API --> sb
  end
  S --- DB[(Postgres 16+)]
  M1 -- your model credential --> AI[Claude or OpenAI]
  M1 -- callbacks over https --> S
```

| Piece | What it is | Lives |
| --- | --- | --- |
| **quellbot app** | The server from this repository's `Dockerfile` and `fly.toml`: webhooks, the console, run orchestration. Runs no model. | One always-on Fly Machine |
| **Postgres** | All state: installations, settings, runs, encrypted credentials | Fly Managed Postgres or any Postgres 16+ |
| **sandbox app** | An empty Fly app that only hosts run machines, started from the sandbox image | Created on demand, destroyed per run |

## Before you start

- A [Fly.io](https://fly.io) account with a card on file (Fly needs one before it creates machines), and `flyctl` installed and signed in: `fly auth login`.
- A checkout of this repository: `git clone https://github.com/abdulmunimjemal/quellbot.git && cd quellbot`.
- A Postgres 16 or newer you can reach from Fly. See [Database](/deploy/database).
- About 30 minutes.

Pick your names now; Fly app names are global, so prefix them with your team:

```sh
export APP=acme-quellbot            # the server
export SANDBOX_APP=acme-quellbot-sandbox
export ORG=personal                 # or your Fly organisation's slug: fly orgs list
```

## 1. Create the server app

```sh
fly apps create "$APP" --org "$ORG"
```

The repository's [`fly.toml`](https://github.com/abdulmunimjemal/quellbot/blob/main/fly.toml) names no app on purpose, so you pass `-a "$APP"` to every command. It sets what every install shares:

```toml [fly.toml]
primary_region = "iad"          # pick the region nearest your database

[env]
  PORT = "8080"
  RUNNER_BACKEND = "fly-machines"
  TRUST_PROXY = "true"          # only Fly's proxy reaches the app

[http_service]
  internal_port = 8080
  force_https = true
  auto_stop_machines = "off"    # it receives webhooks: never scale to zero
  min_machines_running = 1

[[vm]]
  size = "shared-cpu-1x"        # agent work never runs here
  memory = "512mb"
```

Change `primary_region` to the region closest to your database (`fly platform regions` lists them). One shared CPU and 512 MB is plenty for a team, because agent work never runs on this machine; raise it only if the console feels slow or the logs show memory pressure.

## 2. Create the database

Any Postgres 16 or newer works. Two common choices:

::: code-group

```sh [Fly Managed Postgres]
# Asks for a name, an organisation, a region (pick the app's) and a plan,
# then prints the cluster's connection string. The dashboard shows it too.
fly mpg create
```

```text [Another provider]
Create a Postgres 16+ database at Neon, Supabase, AWS RDS, or your own
server, and copy its connection string. Require TLS:
postgres://user:password@host:5432/quellbot?sslmode=require
```

:::

Fly Managed Postgres is reachable only from inside your Fly organisation's private network. That is what you want for the server, and it means a backup from your own computer goes through `fly mpg proxy`: see [Backups](/deploy/backups#fly-managed-postgres).

quellbot creates its schema on first boot. See [Database](/deploy/database) for sizing, TLS and connection pooling.

## 3. Set the first secrets

The server refuses to start without the settings every deployment needs, and lists all that are missing at once. Before the App exists, set these three, and **none** of the App settings: with no `GITHUB_APP_ID`, private key or `GITHUB_WEBHOOK_SECRET` at all, the server starts in setup mode and serves the page that creates the App (step 5). A placeholder webhook secret would count as a half-configured App, which the server refuses.

Fly never shows a secret again after you set it, so put the two you must keep into shell variables first, and save both in your password manager:

```sh
SECRET_KEY="$(openssl rand -hex 32)"
DATABASE_URL='postgres://...'          # the connection string from step 2
echo "$SECRET_KEY"                     # save this, and DATABASE_URL, before you go on
```

Then set them:

```sh
fly secrets set -a "$APP" --stage \
  PUBLIC_URL="https://$APP.fly.dev" \
  DATABASE_URL="$DATABASE_URL" \
  SECRET_KEY="$SECRET_KEY"
```

If the instance should serve more than the account that will own the App, add `ALLOWED_OWNERS` too, for example `ALLOWED_OWNERS=acme,acme-labs`. See [Who your instance serves](/deploy/github-app#who-your-instance-serves).

::: danger Keep SECRET_KEY
`SECRET_KEY` encrypts every credential quellbot stores and signs every session. If it is lost or changed, every stored credential becomes unreadable and everyone has to reconnect.
:::

`PUBLIC_URL` is the `fly.dev` address for now. To use your own domain, see [step 8](#_8-use-your-own-domain).

## 4. Deploy

```sh
VERSION="v$(sed -n 's/^  "version": "\(.*\)",$/\1/p' package.json)"
fly deploy -a "$APP" -c fly.toml --ha=false --build-arg APP_VERSION="$VERSION"
```

::: warning Keep --ha=false: quellbot runs on one machine
Without it, Fly creates two machines on the first deploy of an app like this one. quellbot keeps some state in memory (the rate limiter, runs in progress, connect codes), so two machines would each see half of it. `fly machines list -a "$APP"` should show one. If it shows two, run `fly scale count 1 -a "$APP"`.
:::

Fly builds the image from the `Dockerfile`, starts the machine, and applies the database migrations on first boot. Watch it:

```sh
fly logs -a "$APP"
```

```text
warn [boot] no GitHub App is configured yet: open https://acme-quellbot.fly.dev/setup/github-app to create one, then set the values it shows
[boot] migrations: applied 6
[boot] persistence: postgres
[boot] runner: fly-machines
[boot] quellbot v0.11.0 listening on :8080 (app=unset, runner=fly-machines)
```

::: check
`curl https://$APP.fly.dev/healthz` answers `{"ok":true,...,"db":true,"appConfigured":false,...}`.
:::

## 5. Create the GitHub App

Open `https://$APP.fly.dev` in a browser. With no App configured it shows the setup page. Follow [Create the GitHub App](/deploy/github-app): pick the owner (your organisation, or your own account), press **Create the App on GitHub**, confirm on GitHub.

The page then prints a `fly secrets set` command with your App's values. Run it, replacing `<your-app>` with `$APP`:

```sh
fly secrets set -a "$APP" \
  GITHUB_APP_ID='123456' \
  GITHUB_APP_SLUG='acme-quellbot' \
  GITHUB_APP_CLIENT_ID='<client ID>' \
  GITHUB_OAUTH_CLIENT_SECRET='<client secret>' \
  GITHUB_WEBHOOK_SECRET='<webhook secret>' \
  GITHUB_APP_PRIVATE_KEY='<the private key, as the page prints it>'
```

Setting secrets restarts the machine with them. The setup page closes, and `/` now opens the console sign-in. Then install the App on the repositories quellbot should work on. An App owned by an organisation lets that organisation's members sign in; see [Manage your team](/deploy/team).

## 6. Set up the runner

Runs need three things: the sandbox app the machines are created in, the image they start from, and a token that may create machines there.

```sh
# The app that hosts run machines. It runs nothing on its own.
fly apps create "$SANDBOX_APP" --org "$ORG"
```

Pick the image:

::: code-group

```sh [Published image]
# The project's sandbox image on GHCR, from the release your server runs
# (each release publishes it as :v<version>). Pin it by digest, so every run
# starts from exactly the same image until you choose to upgrade.
VERSION="v$(sed -n 's/^  "version": "\(.*\)",$/\1/p' package.json)"   # the release you deploy
IMG="ghcr.io/abdulmunimjemal/quellbot-sandbox:$VERSION"
docker buildx imagetools inspect "$IMG" --format '{{.Manifest.Digest}}'
# -> sha256:...   Add it to the name: ghcr.io/abdulmunimjemal/quellbot-sandbox@sha256:...
# This only reads the digest, so it works on any computer, Apple Silicon included.
```

```sh [Build your own]
# Builds sandbox/ for linux/amd64, pushes it to your Fly registry and prints
# the digest. Needs Docker running.
./scripts/fly-deploy.sh "$SANDBOX_APP"
```

:::

Mint a token for the organisation that owns the sandbox app (a year is the longest Fly allows; put a reminder in your calendar), and give the server all three:

```sh
fly secrets set -a "$APP" \
  FLY_SANDBOX_APP="$SANDBOX_APP" \
  SANDBOX_IMAGE_DIGEST='ghcr.io/abdulmunimjemal/quellbot-sandbox@sha256:...' \
  FLY_API_TOKEN="$(fly tokens create org "$ORG" --name quellbot-runner --expiry 8760h)"
```

This is the **deployment runner**: every account on the server uses it. Alternatively, leave these unset and let each account connect its own Fly runner on **Connections** in the console (`npx quellbot-connect fly`, see [The connect CLI](/connect/cli#fly)); then set `DEFAULT_SANDBOX_IMAGE` to the image digest so the server knows what to launch.

::: details What a run machine gets
Each run creates one machine in `$SANDBOX_APP` with `auto_destroy`, 1 shared CPU and 1 GB of memory, the run's inputs in its environment (your model credential, a short-lived **read-only** token for the one repository, and a one-time callback token), and a deadline. It calls the server back over `https` at `PUBLIC_URL` (or `RUNNER_CALLBACK_URL`), which is why a Fly runner needs an `https` address. A build does not push: it posts the files it changed to the server, which runs them through the policy gate and only then commits them to a `quellbot/` branch. The machine is destroyed when the run ends.
:::

## 7. Check the deployment

```sh
fly ssh console -a "$APP" -C "node /app/src/cli/quellbot.ts doctor"
```

Every check should pass except **Any model**, which you fix next, and possibly **Recent deliveries** before anything has happened. See [Check a deployment](/deploy/doctor) for what each check means.

## 8. Use your own domain

```sh
fly certs add quellbot.acme.dev -a "$APP"
```

Fly prints the DNS records to create: a `CNAME` from `quellbot.acme.dev` to `$APP.fly.dev` (or `A` and `AAAA` records for an apex domain). When `fly certs show quellbot.acme.dev -a "$APP"` says the certificate is issued, move quellbot over:

1. On the App's settings page on GitHub, change the **Homepage URL**, **Callback URL** (`/auth/github/callback`) and **Webhook URL** (`/webhooks/github`) to the new host.
2. `fly secrets set -a "$APP" PUBLIC_URL=https://quellbot.acme.dev`

After the restart, browsers that open the old `fly.dev` address are redirected to the new one; webhooks, runner callbacks and `/healthz` keep answering on both. See [Domains and HTTPS](/deploy/domains).

## 9. Sign in and connect a model

Open `PUBLIC_URL`, press **Continue with GitHub**, and follow **Get started**. Connect a model under **Connections**: a [Claude subscription](/connect/claude-subscription), an [Anthropic API key](/connect/anthropic-api-key), a [ChatGPT subscription](/connect/chatgpt-subscription) or an [OpenAI API key](/connect/openai-api-key).

Then open an issue whose title starts with `quell:` in an installed repository. A plan, then a pull request, follow within minutes; `fly machines list -a "$SANDBOX_APP"` shows the run machine while it works.

## Costs

You pay Fly directly. These are [Fly's list prices](https://fly.io/docs/about/pricing/) for the `iad` region, read on 20 December 2026. Other regions cost more or less, and traffic is extra.

| What | Price |
| --- | --- |
| **The server machine**, always on: `shared-cpu-1x` with 512 MB | $3.69 a month |
| **Run machines**: one shared CPU and 1 GB, billed per second while a run lasts | $6.70 for a full month of running, so a 5-minute run is about $0.0008 |
| **The database**: Fly Managed Postgres | from $4 a month (Developer) or $38 a month plus storage (Basic) |

With the smallest database that is about $8 a month before model costs. A Postgres you already have makes it less.

Model usage is billed by your model provider (or covered by your subscription). quellbot itself is free. The console's **Usage & budget** page estimates the Fly cost of each run; set `FLY_MACHINE_USD_PER_SEC` to match your machine price, or `0` to leave it out.

## Security notes

- **Each run is its own VM.** An escape from the agent's sandbox lands in a Firecracker microVM that is destroyed minutes later, not on the machine that holds your secrets and database connection.
- **A run never holds the App's permissions.** Its GitHub token can only read the one repository; every write, the build's branch included, is made by the server after the policy gate.
- **The server holds a token that may create machines** in your Fly organisation. Keep the sandbox app in an organisation that holds nothing else important, or use a dedicated organisation for it.
- **Egress is deny-by-default.** A run machine starts the sandbox image as root, inside its own VM, and the image's init script installs a firewall and an allowlisting proxy before anything untrusted runs. The agent can then reach its model provider, the server's callback URL and, for a build, the registries in `SANDBOX_EGRESS_REGISTRIES`; `github.com` only while the repository is cloned; and nothing else, Fly's private network and DNS included. It runs as an unprivileged user with no capabilities, so it cannot undo the rules. Everything runs inside the run machine itself, so there is no extra machine to pay for. An allowed host can still carry data to an attacker's account on the same service; see [Runner egress](/understand/security#runner-egress).
- **Secrets live in Fly secrets only**, never in `fly.toml` or the image. The image ships no `.env` and no `.pem` (`.dockerignore`).

## Keep it running

- **Upgrades**: read the changelog, back up the database, then deploy the new tag. [Upgrading](/deploy/upgrading) has the commands.
- **Backups**: see [Backups](/deploy/backups). Keep `SECRET_KEY` with them.
- **Rolling out from GitHub Actions**: the optional `.github/workflows/deploy.yml` deploys a published release after an approval comment. It does nothing unless the repository variable `DEPLOY_ENABLED` is `true`; its header lists the variables and the `FLY_API_TOKEN` secret it needs.

::: check
1. `curl https://<your-host>/healthz` returns `"ok":true` and `"appConfigured":true`.
2. `quellbot doctor` (step 7) ends with `0 failed`.
3. You can sign in, and **Get started** shows the App installed, a model connected and the runner ready.
4. A `quell:` issue gets a plan and a pull request, and **Runs** in the console lists both.
:::

::: trouble
**The machine exits at once with "quellbot cannot start: N settings need fixing".** The lines after it name each missing or malformed setting. Set them (step 3). A webhook secret or App ID set on its own, before the App exists, is one of them: unset it to start in setup mode.

**`fly deploy` passes, but the health check fails.** The server cannot reach the database, or a migration failed. `fly logs -a "$APP"` names the problem; the doctor's **Database** section says more.

**The setup page shows `http://localhost` URLs.** `PUBLIC_URL` is not set. Set it (step 3) before creating the App, or the App's webhook points nowhere.

**Plans and reviews never start; the log says `[placement] OFF` or `no Fly runner connected`.** The runner secrets are missing or incomplete (step 6). The doctor's **Fly runner** check names what is missing.

**"Fly rejected this token" in the doctor or the log.** The token expired, was revoked, or belongs to another organisation than the sandbox app. Mint a new one for the right organisation (step 6).

**Runs fail with an image error.** `SANDBOX_IMAGE_DIGEST` points at an image Fly cannot pull: a private registry, a typo, or a deleted tag. Use the digest form, and a public image or your Fly registry.

**Runs start but never report back.** Run machines call back to `PUBLIC_URL` over `https`. If you changed the domain, check that `PUBLIC_URL` matches it and that the certificate is issued.

**Sign-in fails after moving to your own domain.** The App's **Callback URL** on GitHub still points at the old host (step 8).
:::
