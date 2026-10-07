---
name: sql-migrations
purpose: Locking, data loss and ordering in SQL migrations.
paths: **/migrations/**/*.sql, **/migration/**/*.sql, **/migrate/**/*.sql, **/*migration*.sql, **/schema.sql
---
SQL migrations:
- Locks: a change that rewrites or locks a large table while it runs, such as adding a column with a volatile default, adding NOT NULL to an existing column without a checked constraint first, changing a column's type, or creating an index without CONCURRENTLY (or the database's equivalent) on a table that is in use.
- Data loss: DROP TABLE, DROP COLUMN, a narrowing type change or a TRUNCATE with no copy or backfill first, especially when the running code still reads the column. The old version of the code keeps running during a deploy, so a column it needs must outlive it.
- Order and history: an edit to a migration that has already run (add a new one instead), a duplicate or out-of-order number, and a backfill of a large table inside the same transaction as the schema change.
- Safety: a statement that fails on a second run when the project expects idempotent migrations (IF NOT EXISTS, IF EXISTS), and a new foreign key or unique constraint that existing rows would violate.
