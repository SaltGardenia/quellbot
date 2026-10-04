# Check a deployment

`quellbot doctor` checks a running deployment from end to end and prints one line per check: **PASS**, **WARN** (works, but look at it) or **FAIL** (something is broken), each problem with the fix underneath. Run it after every install, upgrade or settings change, and first whenever something does not work.

It only reads. It changes nothing, and it never prints a secret: only whether each one is set and whether it works.

## Run it

It reads the same settings as the server, so run it where the server runs:

::: code-group

```sh [Docker Compose]
docker compose exec quellbot node src/cli/quellbot.ts doctor
```

```sh [Fly.io]
fly ssh console -a <your-app> -C "node /app/src/cli/quellbot.ts doctor"
```

```sh [From a checkout]
# Reads the environment, plus .env in the current directory.
pnpm doctor
```

:::

![quellbot doctor on a fresh Docker Compose install, before the GitHub App exists: the App settings fail and point at the setup page, the database and the Docker runner pass](/screenshots/doctor-first-boot.png)

Above: a real first boot with Docker Compose, before the GitHub App exists. The server runs in setup mode, so the App settings fail and each points at the setup page; the database, the migrations and the Docker runner already pass.

It exits with status `1` when any check failed and `0` otherwise, so a script or a CI job can stop on it. `--json` prints the checks as JSON instead, and `--no-color` plain text.

## What it checks

```mermaid
flowchart LR
  E[Environment] --> D[Database]
  D --> G[GitHub App]
  G --> W[Webhooks]
  W --> R[Runner]
  R --> M[Model credentials]
```

Checks that depend on an earlier one are **SKIP**ped when it failed: with no usable private key there is no point asking GitHub about webhooks.

### Environment

The doctor reads the environment with the server's own loader, so it judges every variable by the same definitions the server boots with (`src/config/settings.ts`, also the source of the [environment reference](/configure/environment)). Anything that would stop the server is a **FAIL** here, in the loader's words: a required setting that is missing, or any set value that is malformed, such as `RUNNER_BACKEND=ssh` or `DOCKER_RUNNER_CPUS=lots`.

| Check | Fails or warns when |
| --- | --- |
| Each required setting: `PUBLIC_URL`, `GITHUB_APP_ID`, `GITHUB_WEBHOOK_SECRET`, `DATABASE_URL`, `SECRET_KEY` | Missing or malformed (fail). With `NODE_ENV=development`, missing ones run on stand-ins (warn) |
| `GITHUB_APP_PRIVATE_KEY` or `_PATH` | Neither set, not a PEM, or the file cannot be read (fail); set but not a usable key (fail). The fix points at your server's [App setup page](/deploy/github-app) |
| `PUBLIC_URL` | Plain `http` (warn): a `localhost` address GitHub cannot reach, or webhooks and cookies in clear text |
| `SECRET_KEY` | Shorter than 32 characters, or equal to `GITHUB_WEBHOOK_SECRET` (warn) |
| Console sign-in | `GITHUB_APP_CLIENT_ID` (or `GITHUB_OAUTH_CLIENT_ID`) or `GITHUB_OAUTH_CLIENT_SECRET` missing (fail) |
| `ALLOWED_OWNERS` | Holds a name that is not a GitHub login (fail). Shows who is served: the listed accounts, or the App's owner when unset |
| `NODE_ENV` | `development` (warn): never expose such a server |

### Database

| Check | Fails or warns when |
| --- | --- |
| Connection | It cannot connect (fail, with the driver's error); Postgres is older than 16 (warn) |
| Migrations | The database has migrations this release does not ship, so a newer release migrated it, or its recorded names differ from this build's files (fail); some are pending, or the database is empty or from before numbered migrations (warn: the next boot applies them, so take a backup first) |

### GitHub App

| Check | Fails or warns when |
| --- | --- |
| Credentials | GitHub refuses the App's signed token, or the key belongs to another App id (fail) |
| `GITHUB_APP_SLUG` | It differs from the App's real slug, so `@mentions` and the install link are wrong (warn) |
| Permissions | A repository permission quellbot uses is missing or too low, or **Members: read** is missing while a served organisation has installed the App, so its members cannot sign in (fail); only the email or, with no organisation, the members permission is missing (warn) |
| No workflows permission | The App holds `workflows`, which quellbot never needs (warn) |
| Events | An event quellbot routes is not subscribed, so that feature never starts (fail) |
| Installations | The App is not installed anywhere yet (warn) |
| Served accounts | The App is installed on an account this instance does not serve, so webhooks from it are ignored (warn). Add it to `ALLOWED_OWNERS` or uninstall the App there |

The permission and event lists are the same ones the [setup page](/deploy/github-app#what-the-app-may-do) creates the App with.

### Webhooks

| Check | Fails or warns when |
| --- | --- |
| Webhook URL | The App sends webhooks somewhere other than `PUBLIC_URL/webhooks/github` (fail) |
| Recent deliveries | The latest delivery failed (fail: a `401` means the webhook secrets differ; anything else that GitHub cannot reach the server); some older ones failed (warn); nothing was delivered recently (warn) |

It reads GitHub's own delivery log for the App, the same list as the **Advanced** tab on the App's settings page, which covers the last few days.

### Runner

| Check | Fails or warns when |
| --- | --- |
| `RUNNER_BACKEND` | Not `fly-machines` or `docker` (fail) |
| Docker | The Docker Engine does not answer on the socket (fail: usually the socket is not mounted, or the server's user is not in its group) |
| Sandbox image | The image is not on the host yet, so the first run waits for a large download (warn) |
| Fly runner | The token is rejected, or only some of `FLY_API_TOKEN`, `FLY_SANDBOX_APP` and `SANDBOX_IMAGE_DIGEST` are set (fail); there is no runner at all, neither for the deployment nor connected by an account (warn) |
| Callback URL | Runners cannot call back: Fly needs `https`, Docker needs `https` or an address on the same host (fail) |

### Model credentials

| Check | Fails or warns when |
| --- | --- |
| Encryption key | A stored credential cannot be decrypted with this `SECRET_KEY`, which means the key changed since it was saved (fail) |
| Any model | There is no model credential anywhere yet, neither `MODEL_CREDENTIAL` nor one connected in the console (warn) |

It only checks that credentials exist and decrypt. To test one against its provider, press **Test connection** on **Connections** in the console.

## A healthy deployment

Once the App exists and is installed, the same command reads like this (an example; your names and counts differ):

```text
quellbot doctor  dev  https://quellbot.acme.dev

Environment
  PASS  PUBLIC_URL               https://quellbot.acme.dev
  PASS  GITHUB_APP_ID            123456
  PASS  GITHUB_WEBHOOK_SECRET    set
  PASS  DATABASE_URL             set
  PASS  SECRET_KEY               set (64 characters)
  PASS  App private key          set and parses as a private key
  PASS  Console sign-in          client Iv23liExampleClientId
  PASS  ALLOWED_OWNERS           @acme

Database
  PASS  Connection               connected (Postgres 16)
  PASS  Migrations               up to date (0004_installation_accounts)

GitHub App
  PASS  Credentials              signed in as acme-quellbot (acme-quellbot, id 123456)
  PASS  Permissions              every permission quellbot uses, and no workflows permission
  PASS  Events                   subscribed to every event quellbot routes
  WARN  Installations            the App is not installed anywhere yet
                                 -> Install it: https://github.com/apps/acme-quellbot/installations/new

Webhooks
  PASS  Webhook URL              https://quellbot.acme.dev/webhooks/github
  WARN  Recent deliveries        GitHub has not sent this App any webhook recently
                                 -> Open an issue or a pull request in an installed repository, then run the doctor again.

Runner
  PASS  RUNNER_BACKEND           docker
  PASS  Docker                   the Docker Engine answers at /var/run/docker.sock
  PASS  Sandbox image            ghcr.io/abdulmunimjemal/quellbot-sandbox:latest
  PASS  Callback URL             runner containers call back to http://quellbot:8080

Model credentials
  WARN  Any model                no Claude or OpenAI credential anywhere yet, so nothing can run
                                 -> Sign in to the console and connect one under Connections.

18 passed, 3 to look at, 0 failed
```

::: check
The summary line ends in `0 failed`, and every **WARN** left is one you understand and accept (for example **Any model** before you have connected a credential).
:::

::: trouble
**`docker compose exec` says the service is not running.** The server is restarting in a loop. `docker compose logs quellbot` shows why, usually a failed migration or a missing setting. The doctor can still run in a one-off container: `docker compose run --rm quellbot node src/cli/quellbot.ts doctor`.

**Database: "cannot connect" from inside the container, but `psql` works on the host.** Inside Compose the database host is the service name `postgres`, not `localhost`. Leave `DATABASE_URL` unset in `.env` to use the bundled database.

**GitHub App: "GitHub refused the App" with `401`.** The private key and the App id belong to different Apps, or the key was deleted on GitHub. Generate a new key on the App's settings page.

**Recent deliveries: the latest got `401`.** `GITHUB_WEBHOOK_SECRET` differs from the secret on the App. Set one value in both places, restart, and redeliver from the App's **Advanced** tab.

**Recent deliveries: the latest got no answer or a `5xx`.** GitHub could not reach the server, or the proxy in front of it failed. Check DNS, the certificate, and that `curl https://<your-host>/healthz` answers from outside.

**Runner: "cannot reach the Docker Engine" with `EACCES`.** The server's user is not in the socket's group. On Linux, set `DOCKER_GID` to `stat -c %g /var/run/docker.sock` in `.env` and `docker compose up -d`.

**Model credentials: stored credentials cannot be decrypted.** `SECRET_KEY` changed. Put the old value back if you have it; otherwise reconnect each credential in the console.
:::
