# Environment reference

<!-- Generated from src/config/settings.ts by `pnpm docs:environment`. Edit that file, not this page. -->

quellbot's server is configured with environment variables: the GitHub App, the database, the encryption key, the runner and optional extras such as alert email. Set them the way your host keeps secrets (`fly secrets set`, a Compose `environment:` block, a systemd unit). A `.env` file in the working directory is read too, and a variable that is already set wins over it.

## How the server checks them

The server reads every variable once, at boot, and checks it before doing anything else:

- A variable marked **required** must be set. A missing one stops the server.
- A set value that does not parse, such as `PORT=eighty` or `LOG_LEVEL=loud`, stops the server too. An empty value counts as unset.
- Every problem is logged at once, so one restart is enough to fix them all. Secret values are never written to the log.
- No secret falls back to a built-in value. The one exception is `NODE_ENV=development`, for a local checkout: required settings may then be missing, and development values stand in for the webhook secret and the encryption key.

Variables marked <Badge type="warning" text="secret" /> hold credentials. Keep them in a secret store, never in a committed file.

## Server

Where the server listens, the address people and GitHub reach it on, and whether this is a development checkout.

| Variable | Required | Default | What it does |
| --- | --- | --- | --- |
| `NODE_ENV` |  | a real deployment | Set to `development` on a local checkout: the server then starts without the required settings below, using development values for the webhook secret and the encryption key, and an in-memory store when `DATABASE_URL` is unset. Any other value, or none, is a real deployment, and a missing required setting stops the server. |
| `PORT` |  | `8788` | The port the server listens on. |
| `PUBLIC_URL` | yes | `http://localhost:<PORT>` in development | The server's public address, such as `https://quellbot.example.com`. Sign-in redirects, links in comments and email, and Fly runner callbacks use it, and browsers that reach the console on another address are redirected to it. |
| `TRUST_PROXY` |  | `false` | Set to `true` only when the server is reachable solely through Fly.io's proxy, which sets `Fly-Client-IP` itself; the rate limiter then keys on that header. Anywhere else the header could be forged, so only the connection address counts. |
| `APP_VERSION` |  | `dev` | The release tag, baked into the image by the release build and reported by `/healthz`. |
| `QUELLBOT_REPO_URL` |  | `https://github.com/abdulmunimjemal/quellbot` | The quellbot repository the console's "Report an issue" links lead to. Set it when you run a fork. |

## GitHub App

The GitHub App the server acts as, and the accounts it serves. See [Create the GitHub App](/deploy/github-app) for where each value comes from.

| Variable | Required | Default | What it does |
| --- | --- | --- | --- |
| `GITHUB_APP_ID` | yes |  | The App's numeric ID, from its settings page. Before the App exists, leave it, the private key and the webhook secret all unset: the server then starts in setup mode and serves [the page that creates the App](/deploy/github-app) at `/setup/github-app`. |
| `GITHUB_APP_PRIVATE_KEY` <Badge type="warning" text="secret" /> |  |  | The App's private key, the whole PEM. Newlines may be written as `\n`, which suits a secret store. A deployment sets this or `GITHUB_APP_PRIVATE_KEY_PATH`; this one wins when both are set. |
| `GITHUB_APP_PRIVATE_KEY_PATH` |  |  | A file holding the App's private key, instead of `GITHUB_APP_PRIVATE_KEY`. |
| `GITHUB_WEBHOOK_SECRET` <Badge type="warning" text="secret" /> | yes |  | The App's webhook secret. Every delivery's signature is checked against it before anything else happens. |
| `ALLOWED_OWNERS` |  | the account that owns the GitHub App | A comma-separated list of the GitHub organisations and users this instance serves, such as `acme,octocat`. Installations owned by anyone else are ignored and logged, and only members of these accounts can sign in to the console. See [Who your instance serves](/deploy/github-app#who-your-instance-serves). |
| `GITHUB_APP_SLUG` |  | `quellbot` | The App's slug, from its public page URL. |
| `BOT_HANDLE` |  | the App slug | The @-handle quellbot answers to in comments. |
| `INSTALL_URL` |  | `https://github.com/apps/<GITHUB_APP_SLUG>/installations/new` | Where the console sends people to install the App. |

## Console sign-in

The GitHub OAuth client people sign in to the console with. Without one the server runs, but nobody can sign in.

| Variable | Required | Default | What it does |
| --- | --- | --- | --- |
| `GITHUB_APP_CLIENT_ID` |  |  | The App's own OAuth client ID, used for console sign-in. |
| `GITHUB_OAUTH_CLIENT_ID` |  |  | A separate OAuth app's client ID, instead of the App's own. Wins over `GITHUB_APP_CLIENT_ID`. |
| `GITHUB_OAUTH_CLIENT_SECRET` <Badge type="warning" text="secret" /> |  |  | The client secret that goes with the client ID. The callback URL is `<PUBLIC_URL>/auth/github/callback`. |

## Database and encryption

Where state is kept, and the key that encrypts stored credentials and signs console sessions.

| Variable | Required | Default | What it does |
| --- | --- | --- | --- |
| `DATABASE_URL` <Badge type="warning" text="secret" /> | yes |  | The Postgres connection URL (Postgres 16 or newer). The schema is migrated at boot. In development, leaving it unset keeps everything in memory until the process stops. |
| `SECRET_KEY` <Badge type="warning" text="secret" /> | yes |  | The key that encrypts every stored credential (AES-256-GCM) and signs console sessions. Use a long random value, such as `openssl rand -hex 32`, different from the webhook secret. Changing it later makes every stored credential unreadable, so keep it with your backups. |

## Runners

Where agent work runs. The control plane never runs a model itself: when no runner resolves for an account, the feature is off. See [Runners](/understand/architecture#runners).

| Variable | Required | Default | What it does |
| --- | --- | --- | --- |
| `RUNNER_BACKEND` |  | `fly-machines` | Where agent work runs: `fly-machines`, a throwaway Fly.io machine per run, or `docker`, a throwaway container on this host. |
| `RUNNER_CALLBACK_URL` |  | `PUBLIC_URL` | Where a runner reaches the server. A Docker runner on the same host usually needs an address on the Docker network; the Fly runner needs `https`. |
| `SANDBOX_EGRESS` |  | `locked` | What a runner may reach on the network. `locked` refuses everything except the run's model provider, `github.com` while the sandbox clones (before the agent starts), the server's callback URL and, for builds, the registries in `SANDBOX_EGRESS_REGISTRIES`; DNS and direct connections are refused too. `open` turns that off and the server logs a warning at boot: use it only to debug, never on repositories strangers can write to. See [Security model](/understand/security#runner-egress). |
| `SANDBOX_EGRESS_REGISTRIES` |  | `npm,pypi,crates,go` | The package registries a build may download dependencies from, for its tests. A comma-separated list of `npm`, `pypi`, `crates`, `go` (each one its default hosts, listed on [Security model](/understand/security#runner-egress)), and host names: `registry.example.com`, `*.example.com` or `host:port` (port 443 when none is named). `none` allows no registry. While a build runs the repository's `verify.setupCommands`, these are the only hosts it can reach. Plans, reviews, CI triage and replies never get one. |
| `FLY_API_TOKEN` <Badge type="warning" text="secret" /> |  |  | A Fly.io token for the deployment's own runner, used by accounts that have not connected one. |
| `FLY_SANDBOX_APP` |  |  | The Fly app the deployment's own runner machines start in. |
| `SANDBOX_IMAGE_DIGEST` |  |  | The sandbox image the deployment's own runner machines start from. |
| `DEFAULT_SANDBOX_APP` |  | `FLY_SANDBOX_APP`, else `quellbot-sandbox` | The Fly app name the console suggests when an account connects its own Fly.io runner. |
| `DEFAULT_SANDBOX_IMAGE` |  | `SANDBOX_IMAGE_DIGEST` | The sandbox image an account's own Fly.io runner uses when it names none. |
| `FLY_MACHINE_USD_PER_SEC` |  | `0.0000027`, about a shared-cpu-1x machine with 2 GB | The Fly.io machine rate the console uses to estimate infrastructure cost. `0` leaves that estimate out. |

## Docker runner

Used only when `RUNNER_BACKEND=docker`. See [Docker](/deploy/docker).

| Variable | Required | Default | What it does |
| --- | --- | --- | --- |
| `DOCKER_HOST` |  | `unix:///var/run/docker.sock` | Where the Docker Engine listens: `unix:///path/to/socket`, or `tcp://host:port` without TLS. A remote daemon over TLS is not supported; run quellbot on the Docker host instead. |
| `SANDBOX_IMAGE` |  | `ghcr.io/abdulmunimjemal/quellbot-sandbox:v<version>`, the sandbox of this server's own release | The sandbox image each container starts from. To build your own: `docker build -t quellbot-sandbox:local sandbox`, then set `SANDBOX_IMAGE=quellbot-sandbox:local`. |
| `DOCKER_RUNNER_NETWORK` |  | `quellbot-runners` | The bridge network runner containers join. Created if it does not exist. |
| `DOCKER_RUNNER_CPUS` |  | `1` | CPUs per container. Fractions such as `1.5` are allowed. |
| `DOCKER_RUNNER_MEMORY_MB` |  | `1024` | Memory per container, in MB. There is no swap on top. |
| `DOCKER_RUNNER_PIDS` |  | `512` | The most processes one container may run. |
| `DOCKER_RUNNER_USER` |  | the image's user | Run containers as this user (for example `1001:1001`) instead of the one the image names. Only needed for your own image if it runs as root. |
| `DOCKER_RUNNER_LOGS` |  | failed runs only | Set to `all` to stream every line of container output to the server log (redacted). Otherwise only the last 40 lines of a failed run are logged. |

## Models

The deployment-wide model credential and default models. Accounts usually connect their own credential in the console.

| Variable | Required | Default | What it does |
| --- | --- | --- | --- |
| `MODEL_CREDENTIAL` <Badge type="warning" text="secret" /> |  |  | A deployment-wide Claude credential, used by accounts that have not connected their own: a Claude subscription token or an Anthropic API key. |
| `MODEL_CREDENTIAL_KIND` |  | `claude_oauth_token` | What `MODEL_CREDENTIAL` is: `claude_oauth_token` or `anthropic_api_key`. |
| `DEFAULT_MODEL_TIER` |  | `sonnet` | The Claude tier used when nothing picks a model: `sonnet` or `opus`. |
| `DEFAULT_MODEL` |  | the tier default | An exact Claude model id to use instead of the tier default. |
| `DEFAULT_MODEL_CODEX` |  | Codex's own default | The Codex model used when nothing picks one. |
| `DEFAULT_EFFORT_CODEX` |  | `medium` | The Codex reasoning effort used when nothing picks one: `low`, `medium`, `high`, `xhigh`, `max`, `ultra`. |

## Budgets

Deployment defaults for spend. A value above the hard ceiling is lowered to it. See [Budgets and alerts](/use/budgets).

| Variable | Required | Default | What it does |
| --- | --- | --- | --- |
| `DEFAULT_MONTHLY_CAP_CENTS` |  | `2000` | The monthly cap for an account that has not set its own, in cents. At most 20000. |
| `DEFAULT_PER_RUN_CAP_CENTS` |  | `100` | The most one run on an Anthropic API key may spend, in cents: the runner stops the run when it is reached. A deployment safety limit, not an account setting. At most 500. |
| `DEFAULT_MAX_CONCURRENCY` |  | `1` | How many runs may work at once. At most 4. |
| `MAX_MODEL_CALLS_PER_RUN` |  | `40` | The runaway guard: the most turns (model calls) one build may take before the runner stops it. Plans, reviews and replies take fewer. At most 1000. |

## Alert email

Optional. With SMTP or Resend configured, credential and budget alerts are also emailed. SMTP wins when both are set. See [Budgets and alerts](/use/budgets).

| Variable | Required | Default | What it does |
| --- | --- | --- | --- |
| `SMTP_HOST` |  |  | The SMTP server to send alert mail through. |
| `SMTP_PORT` |  | `587` | The SMTP port. |
| `SMTP_SECURE` |  | by port | `true` for TLS from the first byte (usually port 465), `false` for STARTTLS. |
| `SMTP_USER` |  |  | The SMTP user name. |
| `SMTP_PASSWORD` <Badge type="warning" text="secret" /> |  |  | The SMTP password. |
| `RESEND_API_KEY` <Badge type="warning" text="secret" /> |  |  | A Resend API key, to send through Resend instead of SMTP. |
| `MAIL_FROM` |  |  | The sender address, such as `quellbot <alerts@example.com>`. |
| `MAIL_REPLY_TO` |  |  | A reply-to address for alert mail. |

## Logs

The server writes one line per event to standard output (errors and warnings to standard error). Every line passes through the same secret redaction as the stored run events, so a token that ends up in an error message is replaced with `[REDACTED]`.

| Variable | Required | Default | What it does |
| --- | --- | --- | --- |
| `LOG_LEVEL` |  | `info` | The lowest level written: `debug`, `info`, `warn` or `error`. |
| `LOG_FORMAT` |  | `text` | `text` for lines a person reads, such as `warn [review] acme/api#12 delta compare failed`, or `json` for one JSON object per line with `ts`, `level`, `scope` and `msg`, for a log pipeline. |
