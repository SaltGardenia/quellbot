# Database

quellbot keeps all of its state in one PostgreSQL database: installations, account and repository settings, runs and their events, usage, alerts, the webhook delivery ledger, and the encrypted model and runner credentials. The server and the runners hold nothing that matters between runs, so this database (plus `SECRET_KEY`) is your whole install.

This page covers which Postgres works, how the schema is created and kept up to date, connection strings and TLS, sizing, and what is stored where.

## What works

| | |
| --- | --- |
| **Version** | PostgreSQL 16 or newer. The doctor warns on anything older. |
| **Extensions** | None. |
| **Where** | Anywhere the server can reach: the `postgres` service in [Docker Compose](/deploy/docker), Fly Managed Postgres, Neon, Supabase, AWS RDS, Cloud SQL, or your own server. |
| **One database per instance** | quellbot uses the `public` schema of the database in `DATABASE_URL`. Do not share that database with another instance of quellbot. Other schemas a provider adds (auth, storage) are ignored. |

With no `DATABASE_URL` at all, the server keeps everything in memory and loses it on restart. That is for development only, and the doctor fails it.

## Connection strings

```ini [.env]
DATABASE_URL=postgres://quellbot:<password>@db.example.com:5432/quellbot?sslmode=require
```

- **TLS.** Add `sslmode=require` for any database reached over a network you do not control; hosted providers usually require it. The bundled Compose database is on a private Docker network and does not need it.
- **Passwords.** Percent-encode characters that mean something in a URL (`@`, `:`, `/`, `#`, `?`), or use a password of letters and digits.
- **Poolers.** Prefer a direct connection. If your provider puts PgBouncer in front, use its **session** mode: the server keeps a small pool of its own and uses prepared statements, which transaction-mode poolers may not support.

Check it from where the server runs:

```sh
docker compose exec quellbot node src/cli/quellbot.ts doctor     # Docker Compose
fly ssh console -a <your-app> -C "node /app/src/cli/quellbot.ts doctor"   # Fly.io
```

The **Database** section reports the connection, the Postgres version and the migration state.

## How the schema is created and upgraded

```mermaid
flowchart TB
  B[server boots] --> L[take advisory lock]
  L --> H{schema_migrations}
  H -- "none applied" --> A[apply 0001, 0002, ...]
  H -- "some pending" --> A
  H -- "all applied" --> S[serve]
  H -- "has a migration<br/>this build lacks" --> X[refuse to start]
  A --> S
  A -- "a migration fails" --> X
```

The schema is a set of numbered SQL files in [`src/db/migrations/`](https://github.com/abdulmunimjemal/quellbot/tree/main/src/db/migrations): `0001_initial.sql` is the whole starting schema, and every later change is the next number. On every boot the server:

1. takes a Postgres advisory lock, so two instances starting together apply each migration exactly once;
2. reads `schema_migrations` and applies each file it has not recorded yet, in order, **each in its own transaction together with its record**, so a migration is either fully applied or not at all;
3. refuses to start, with the reason in the log, if a migration fails, if the database records a migration this build does not ship (a newer release migrated it), or if a recorded name differs from this build's file of the same number.

To apply migrations ahead of a deploy, without starting the server:

```sh
DATABASE_URL='postgres://...' pnpm migrate          # from a checkout
docker compose run --rm quellbot node scripts/migrate.ts   # with Compose
```

Migrations can drop columns, and an older release will not start on a database a newer one has migrated. So **back up before every upgrade that adds a migration**; see [Upgrading](/deploy/upgrading).

::: details A database from before numbered migrations
Databases created by early releases (by the old boot-time `schema.sql`) have tables but no `schema_migrations` rows. The first boot of a release with migrations detects that and, in one transaction, applies `src/db/legacy-baseline.sql` and then `0001_initial.sql`, which bring it to exactly the shape of a fresh database, and records both. A failure rolls everything back and leaves the database as it was. The doctor reports such a database as "from before numbered migrations" until then.
:::

## Sizing

The database is small and quiet: a row per webhook delivery, a few rows per run, and settings. A team with a few dozen repositories and hundreds of runs a month fits comfortably in the smallest paid tier of any provider (1 shared CPU, 1 GB of memory, a few GB of disk). The server opens at most 10 connections.

Put the database in the same region as the server: every webhook and console page makes a few queries, and cross-region latency adds up.

## What is stored, and how

| Data | Table(s) | Protection |
| --- | --- | --- |
| Model credentials (Claude, Codex), per account and per repository | `account_credentials`, `account_codex_credentials`, `repo_settings` | AES-256-GCM, key derived from `SECRET_KEY`. Only the last four characters are stored in clear. |
| Fly runner tokens connected in the console | `account_fly`, `repo_settings` | Same encryption |
| Accounts, triggers, repository settings, budgets | `accounts`, `account_triggers`, `repo_settings` | Plain |
| Runs, their events, activity, usage | `runs`, `run_events`, `activity` | Plain |
| Webhook delivery ids (replay protection) | `trigger_deliveries`, `trigger_events` | Plain |
| Which installation belongs to which account | `installations_map` | Plain |

What is **not** in the database: `SECRET_KEY`, the GitHub App private key and webhook secret, `MODEL_CREDENTIAL`, and mail credentials. They live in the server's environment only. A copy of the database without `SECRET_KEY` cannot decrypt any credential, and a copy of `SECRET_KEY` without the database has nothing to decrypt.

::: danger Keep SECRET_KEY with your backups
Every encrypted column is unreadable without the `SECRET_KEY` it was written with. Store the key in your password manager, separately from the database backups, and never rotate it casually: a new key orphans every stored credential, and every account must reconnect. The doctor's **Encryption key** check catches a changed key.
:::

::: check
1. `quellbot doctor` shows **PASS** for **Connection** (Postgres 16 or newer) and **Migrations** (up to date).
2. `psql "$DATABASE_URL" -c 'select version, name from schema_migrations order by version'` lists every file in `src/db/migrations/`.
3. Restart the server: your settings and runs are still in the console.
:::

::: trouble
**Database: "cannot connect" with `ECONNREFUSED` or a timeout.** The host or port is wrong, or a firewall blocks the server. On Fly, the database must allow connections from Fly (or use Fly's private network); with Compose, the host is `postgres`, not `localhost`.

**"password authentication failed".** The password in `DATABASE_URL` is wrong, or not percent-encoded. With Compose, see [Troubleshooting Compose](/deploy/docker#troubleshooting-compose) if you changed `POSTGRES_PASSWORD` after the first start.

**"SSL is required" or "no pg_hba.conf entry ... no encryption".** Add `?sslmode=require` to `DATABASE_URL`.

**The server refuses to start: "database has migrations this build does not ship".** A newer release migrated this database and you started an older one. Deploy the newer release again, or restore the backup taken before the upgrade.

**"prepared statement ... does not exist" under load.** A transaction-mode pooler sits in front of the database. Use a direct connection or session mode.
:::
