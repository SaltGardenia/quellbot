# Backups

Everything quellbot knows lives in its Postgres database, so backing up that database is backing up quellbot. Runner machines and containers hold nothing between runs. The one thing a database backup cannot give back is `SECRET_KEY`, which is why this page treats them as a pair.

This page covers what to back up, taking a dump by hand, scheduling dumps, the optional nightly GitHub Actions backup, and restoring into a fresh database.

## What to back up

| Item | Where it lives | Without it |
| --- | --- | --- |
| **The database** | Postgres (`DATABASE_URL`) | Settings, run history and every connected credential are gone |
| **`SECRET_KEY`** | Your secret store (Fly secrets, `.env`) | The database restores, but no stored credential can be decrypted: every account reconnects |
| **The GitHub App private key** | Your secret store | Recoverable: generate a new key on the App's settings page |
| **`.env` (Compose)** | The host | Rebuildable from the template, if you still have `SECRET_KEY` |

::: danger Store SECRET_KEY apart from the dumps
Keep a copy of `SECRET_KEY` in a password manager, separately from the database backups. A dump alone cannot decrypt credentials, which is good if the dump leaks. The key alone is useless without the dump. Together they are your install.
:::

## Two layers

Use two independent layers if you can:

1. **Your provider's snapshots**, if it offers them. Most hosted Postgres services take daily snapshots on paid plans, and some offer point-in-time recovery. Check what your plan actually includes; free tiers often have none.
2. **Your own logical dumps**, stored somewhere other than the provider, so losing the provider account does not lose the backups.

## A dump by hand

`pg_dump --format=custom` of the `public` schema is everything quellbot uses:

::: code-group

```sh [Docker Compose]
docker compose exec -T postgres pg_dump -U quellbot -Fc quellbot > quellbot-$(date +%F).dump
```

```sh [Any Postgres]
pg_dump --format=custom --schema=public "$DATABASE_URL" > quellbot-$(date +%F).dump
```

:::

Take one before every [upgrade](/deploy/upgrading) that adds a migration.

### Fly Managed Postgres

The cluster is on your Fly organisation's private network, so `pg_dump` on your computer cannot reach it directly. Open a tunnel with `fly mpg proxy`, then dump through it:

```sh
# Terminal 1: leave it running. The ID is in `fly mpg list`.
fly mpg proxy <cluster-id>

# Terminal 2: your DATABASE_URL, with the host and port replaced.
pg_dump --format=custom --schema=public \
  'postgres://<user>:<password>@localhost:16380/<database>' > quellbot-$(date +%F).dump
```

Fly also keeps backups of the cluster itself: `fly mpg backup list <cluster-id>` shows them. The nightly workflow below cannot reach a private cluster.

### Scheduled, with cron

On the Compose host, a nightly dump that keeps two weeks:

```sh [/etc/cron.d/quellbot-backup]
# m  h  dom mon dow  user  command
17   3  *   *   *    root  cd /srv/quellbot && docker compose exec -T postgres pg_dump -U quellbot -Fc quellbot > /var/backups/quellbot/quellbot-$(date +\%F).dump && find /var/backups/quellbot -name '*.dump' -mtime +14 -delete
```

Then copy `/var/backups/quellbot` off the machine (to object storage, another server) with the tool you already use. A backup on the same disk as the database protects against mistakes, not against losing the machine.

## The nightly backup workflow

The repository ships an optional workflow, [`.github/workflows/backup.yml`](https://github.com/abdulmunimjemal/quellbot/blob/main/.github/workflows/backup.yml), that takes the second layer in GitHub Actions. It runs at 03:17 UTC daily and on demand from the Actions tab:

```mermaid
flowchart TB
  A[pg_dump<br/>schema public] --> B[restore into a<br/>throwaway Postgres 17]
  B --> C{required tables<br/>present?}
  C -- yes --> D[encrypt with gpg<br/>AES256]
  D --> E[workflow artifact<br/>kept 90 days]
  C -- no --> F[workflow fails]
```

1. `pg_dump --format=custom --schema=public` of the application schema.
2. **The dump is restored into a throwaway Postgres in the same run** and checked for the tables the server cannot start without. A dump that will not restore fails the workflow, so a green run means a usable backup, not merely a file.
3. Encrypted with `gpg --symmetric --cipher-algo AES256`.
4. Uploaded as a workflow artifact, kept 90 days.

It is off by default, and skipped on forks. To turn it on in your copy of the repository, set one variable and two secrets:

```sh
gh variable set BACKUP_ENABLED --body true
gh secret set BACKUP_DATABASE_URL   # a Postgres URL for the quellbot database
gh secret set BACKUP_PASSPHRASE     # a long random passphrase you keep safe
```

`BACKUP_DATABASE_URL` must be reachable from GitHub's runners, so this suits a hosted database, not the bundled Compose one on a private network. If your database's direct host is IPv6-only, use your provider's IPv4 pooler in session mode. The workflow retries a failed dump twice, which rides out the occasional cold-connection timeout from hosted poolers.

Keep `BACKUP_PASSPHRASE` in a password manager. Without it the artifacts are unreadable, which is the point, but losing it loses the backups. If the database URL changes, update `BACKUP_DATABASE_URL` together with the server's own `DATABASE_URL`.

## Restoring

Always restore into a **new** database first, check it, then point the server at it. Never restore over the live one.

```mermaid
sequenceDiagram
  autonumber
  actor You
  participant N as New database
  participant S as quellbot server
  You->>You: decrypt the dump (workflow artifacts only)
  You->>N: createdb, pg_restore
  You->>N: check row counts
  You->>S: DATABASE_URL = new database (same SECRET_KEY)
  S->>N: boot: migrations, then serve
  You->>S: quellbot doctor
```

```sh
# 1. From the backup workflow: download the artifact and decrypt it.
printf '%s' "$BACKUP_PASSPHRASE" | gpg --batch --decrypt --passphrase-fd 0 \
  --output quellbot.dump quellbot-<stamp>.dump.gpg

# 2. Restore into a NEW database.
createdb quellbot_restore
pg_restore --no-owner --no-privileges -d quellbot_restore quellbot.dump

# 3. Check what you got before you rely on it.
psql -d quellbot_restore -c 'select count(*) from accounts'
psql -d quellbot_restore -c 'select count(*) from runs'
psql -d quellbot_restore -c 'select version, name from schema_migrations order by version'
```

With Docker Compose, restore into the bundled Postgres under a new name:

```sh
docker compose exec -T postgres createdb -U quellbot quellbot_restore
docker compose exec -T postgres pg_restore -U quellbot --no-owner --no-privileges -d quellbot_restore < quellbot-2026-10-01.dump
```

Then:

4. **Point the server at it.** On Fly: `fly secrets set -a <your-app> DATABASE_URL='...'`. With Compose: set `DATABASE_URL=postgres://quellbot:<password>@postgres:5432/quellbot_restore` in `.env` and `docker compose up -d`.
5. **Keep the same `SECRET_KEY`.** The restored credentials are encrypted with the key in use when they were saved.
6. **Deploy the release the backup was taken with** (or a newer one). An older release refuses a database with migrations it does not know.
7. **Run the doctor.** **Encryption key** must pass: it proves `SECRET_KEY` matches the restored credentials.

For anything exploratory, use a read-only session: `psql "$DATABASE_URL" -c 'set default_transaction_read_only = on'`.

## What is deliberately not backed up

- **Runner machines and containers.** They are thrown away after every run and hold no state.
- **Other schemas.** Hosted providers often add their own (auth, storage). quellbot does not use them; the dumps above are `public` only.
- **Secrets.** `SECRET_KEY`, the GitHub App private key and webhook secret, `MODEL_CREDENTIAL`, and mail credentials live in the server's environment, never in the database. Back them up with your secret store, not with the dumps.

::: check
1. A dump restores into a new database without errors, and `accounts` and `runs` have the row counts you expect.
2. A server pointed at the restored database, with the same `SECRET_KEY`, passes `quellbot doctor`, including **Encryption key**.
3. If you use the workflow, its latest run is green and has an artifact.
:::

::: trouble
**`pg_restore` reports "role ... does not exist".** Add `--no-owner --no-privileges`, as above; the restore then belongs to the user you connect as.

**`pg_dump` fails with "server version mismatch".** Your local `pg_dump` is older than the server. Use one at least as new as the server, or run it inside the Compose `postgres` container as shown.

**The doctor fails Encryption key after a restore.** The server's `SECRET_KEY` is not the one the backup's credentials were saved with. Put that key back; without it, each account must reconnect its credentials.

**The server refuses the restored database: "database has migrations this build does not ship".** The backup came from a newer release. Deploy that release (or newer).

**The backup workflow cannot connect.** `BACKUP_DATABASE_URL` is not reachable from GitHub's runners: an IPv6-only host, a firewall, or a private network. Use your provider's public IPv4 pooler (session mode).
:::
