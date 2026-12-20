# 0013. The schema is numbered migrations, applied once each

**Status:** Accepted

## Context

The schema used to be one `schema.sql` file applied at every boot with `create table if not exists`, and changes were written to be additive so re-running was harmless. That cannot drop a column, rename one, or move data, and it gives no way to know what shape a given database is in. Once other teams run their own instances and upgrade on their own schedule, the schema has to change safely on databases nobody here can see.

## Decision

The schema is a series of numbered SQL files in `src/db/migrations/`: `0001_initial.sql`, then `0002_...`, and so on. `src/db/migrate.ts` applies each one once, in order, at boot and with `pnpm migrate`:

- each migration runs in its own transaction together with the row that records it in `schema_migrations`;
- an advisory lock makes two instances booting at once apply each migration exactly once;
- any failure stops the server: it refuses a database it could not bring up to date, one a newer release has migrated, and one whose recorded names differ from the files.

A database built by the old boot-time schema is recognised and brought to the same shape as a fresh one (`src/db/legacy-baseline.sql`).

## Consequences

- Any change is possible, including drops and data moves, and every database's shape is known.
- **Never edit or rename an applied migration.** Deployments that applied it will never see the edit, and the server refuses to start when a name no longer matches. A change is always the next number.
- A migration must carry existing data forward, because people upgrade live instances.
- A failed migration is a stopped server, which is loud on purpose. The upgrade guide says to back up first.

## Alternatives considered

- **Keep the idempotent schema file.** Rejected: additive-only changes, and no knowledge of the database's state.
- **A migration library.** Not needed; the runner is about two hundred lines and tested against a fake database.
- **Down migrations.** Not written: rolling back means restoring the backup taken before the upgrade, which is safer than running untested reverse SQL on a live database.
