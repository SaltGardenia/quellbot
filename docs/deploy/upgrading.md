# Upgrading

New versions of quellbot are published as tagged releases on GitHub, each with a changelog entry. An upgrade is three things: new server code, sometimes new database migrations, and sometimes a new sandbox image. This page covers reading a release first, backing up, upgrading on Fly.io and with Docker Compose, what happens to the schema, and how to roll back.

## The short version

```mermaid
flowchart TB
  A[Read the release] --> B[Back up the database]
  B --> C[Deploy the new server]
  C --> D{migrations apply<br/>at boot}
  D -- ok --> E[Update the sandbox image]
  E --> F[Run the doctor]
  D -- fails --> G[Server refuses to start:<br/>fix or restore]
```

1. **Read the release** on the [releases page](https://github.com/abdulmunimjemal/quellbot/releases) and [`CHANGELOG.md`](https://github.com/abdulmunimjemal/quellbot/blob/main/CHANGELOG.md). Look for new migrations, new or renamed settings, and new App permissions or events.
2. **Back up the database**, always when the release adds a migration. Migrations can drop columns, and going back afterwards means restoring that backup.
3. **Deploy** the new server. It applies pending migrations on boot.
4. **Update the sandbox image** if the release changed `sandbox/`.
5. **Run the doctor.**

## 1. Read the release

Things a release can ask of you, and where they show up:

| Change | What you do |
| --- | --- |
| New files in `src/db/migrations/` | Back up first (step 2). The doctor shows them as **pending** before you deploy. |
| A new or renamed environment variable | Set it before you deploy. The template in `deploy/compose.env.example` and the [environment reference](/configure/environment) list them. |
| A new App permission or event | Add it on the App's settings page on GitHub (**Permissions & events**), then accept the change on each installation. The doctor's **Permissions** and **Events** checks fail until you do. |
| A new sandbox image | Pull or rebuild it (step 4). |

Upgrade one release at a time when you can, reading each changelog entry. Skipping releases works (migrations are applied in order, every one of them), but you then need every note in between.

## 2. Back up

::: code-group

```sh [Docker Compose]
docker compose exec -T postgres pg_dump -U quellbot -Fc quellbot > quellbot-before-upgrade-$(date +%F).dump
```

```sh [Fly.io or another host]
pg_dump --format=custom --schema=public "$DATABASE_URL" > quellbot-before-upgrade-$(date +%F).dump
```

:::

Keep the file until the new release has run for a while. [Backups](/deploy/backups) covers restoring and automating this.

## 3. Deploy the new server

::: code-group

```sh [Docker Compose]
git fetch --tags
git checkout v1.2.0            # the release you read
APP_VERSION=v1.2.0 docker compose up -d --build   # rebuilds the server and restarts it
docker compose logs -f quellbot
```

```sh [Fly.io]
git fetch --tags
git checkout v1.2.0
fly deploy -a <your-app> -c fly.toml --ha=false --build-arg APP_VERSION=v1.2.0
fly logs -a <your-app>
```

:::

`APP_VERSION` is shown in `/healthz`, the doctor header and the boot log, so you can tell which release is running. If you use the optional `.github/workflows/deploy.yml`, it deploys a published release after an approval comment and stamps the version for you.

On boot the server applies every pending migration, in order, each in its own transaction, under an advisory lock (so a second instance waits instead of racing):

```text
[boot] migration applied: 0004_example_change
[boot] migrations: applied 1
[boot] persistence: postgres
[boot] quellbot v1.2.0 listening on :8080 (app=123456, runner=docker)
```

To apply migrations before switching traffic, run them by hand first with the new code:

```sh
DATABASE_URL='postgres://...' pnpm migrate
```

### If a migration fails

The migration's transaction rolls back, so the database is left exactly as it was before that migration, and the server refuses to start:

```text
[boot] database migration failed: migration 0004_example_change failed: ...
```

Nothing is half-applied. Read the error (often a constraint that old data violates), then either fix the data and start again, or go back to the previous release, which still starts because the failed migration was not recorded.

## 4. Update the sandbox image

Runs start from the sandbox image, which carries the pinned Claude Code and Codex CLIs and speaks the server's protocol. Every release publishes its own, tagged `v` plus its version, and the server and its runners should always come from the same release:

::: code-group

```sh [Docker Compose]
# Nothing to do with the default image: the server uses its own release's
# sandbox and pulls it on the first run. To fetch it ahead of time:
VERSION="v$(sed -n 's/^  "version": "\(.*\)",$/\1/p' package.json)"
docker pull "ghcr.io/abdulmunimjemal/quellbot-sandbox:$VERSION"
# Or, with your own build (the only way on an Apple Silicon Mac or an ARM
# server up to v0.11.0):
docker build -t quellbot-sandbox:local sandbox
```

```sh [Fly.io]
# The new release's image, pinned to its digest:
VERSION="v$(sed -n 's/^  "version": "\(.*\)",$/\1/p' package.json)"
IMG=ghcr.io/abdulmunimjemal/quellbot-sandbox
DIGEST="$(docker buildx imagetools inspect "$IMG:$VERSION" --format '{{.Manifest.Digest}}')"
fly secrets set -a <your-app> SANDBOX_IMAGE_DIGEST="$IMG@$DIGEST"
# Or your own build, which prints the digest:
./scripts/fly-deploy.sh <your-sandbox-app>
```

:::

The Docker runner pulls an image only when it is missing, so an image tag you already have is not refreshed on its own. Runs in progress finish on the image they started with.

::: warning A sandbox image from before the egress lockdown is refused
With `SANDBOX_EGRESS=locked` (the default) the server hands a run its task only when the sandbox reports that it locked its egress down, which images from before the lockdown do not. Such a run fails, and the server log says `refused a task to a sandbox that did not lock its egress down`. Update the sandbox image together with the server: the deployment's own (`SANDBOX_IMAGE`, `SANDBOX_IMAGE_DIGEST`), and any image an account set on its own Fly runner in the console. If you build your own image, rebuild it from the new `sandbox/`.
:::

## 5. Check

```sh
docker compose exec quellbot node src/cli/quellbot.ts doctor             # Docker Compose
fly ssh console -a <your-app> -C "node /app/src/cli/quellbot.ts doctor"  # Fly.io
```

**Migrations** must read up to date, and every other check as before the upgrade.

## Rolling back

| Situation | What to do |
| --- | --- |
| The release added **no** migration | Deploy the previous tag the same way. Nothing else changes. |
| It added migrations, and they **failed** | Deploy the previous tag. The failed migration was rolled back and not recorded, so the old release starts. |
| It added migrations, and they **applied** | The previous release refuses to start ("database has migrations this build does not ship"), on purpose: it would read a schema it does not know. Restore the backup from step 2 into a new database, point `DATABASE_URL` at it, then deploy the previous tag. Work done since the upgrade is lost. |

Restoring is covered step by step in [Backups](/deploy/backups#restoring).

::: check
1. `/healthz` shows the new `version`.
2. `quellbot doctor` reports **Migrations: up to date** and `0 failed`.
3. `select version, name from schema_migrations order by version` lists the new migrations.
4. A `/review` comment on a pull request gets a review: the runner and the sandbox image work.
:::

::: trouble
**The server refuses to start after the upgrade.** The log's first error says why. `database migration failed` means a migration could not apply (see [If a migration fails](#if-a-migration-fails)); a missing setting is named in the log and by the doctor.

**"database has migrations this build does not ship".** You started an older release on a database a newer one migrated. Deploy the newer release, or restore the pre-upgrade backup (see [Rolling back](#rolling-back)).

**"records version N as ... but this build ships ...".** The database was migrated by a build from a different branch. Deploy a release, not a branch, and restore the backup if needed.

**Runs still use the old agent CLI.** The sandbox image was not updated (step 4). With Docker, `docker images` shows when your copy was pulled; on Fly, check `SANDBOX_IMAGE_DIGEST`.

**The doctor fails Permissions or Events after the upgrade.** The release needs a new App permission or event. Add it on GitHub and accept it on each installation.
:::
