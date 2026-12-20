-- Remove the state that only the hosted service needed: the terms consent
-- record and in-app account deletion.
--
-- An account that asked to be deleted was kept as a row with `deleted_at` set
-- until a scheduled purge. The console no longer knows about that marker, so
-- keeping such a row would bring the account back. Finish the deletion the
-- owner asked for instead: remove the account and every row that belongs to
-- it, then drop the columns nothing reads any more.
--
-- There are no foreign keys between these tables apart from run_events ->
-- runs (on delete cascade), so the order below only has to delete what points
-- at an account before the account itself. Account logins are stored
-- lowercased; the comparisons lower() both sides anyway, so a row written by
-- an older release with different casing is not left behind.

create temporary table deleted_accounts on commit drop as
  select lower(login) as login from accounts where deleted_at is not null;

create temporary table deleted_installations on commit drop as
  select installation_id from installations_map
  where lower(account_login) in (select login from deleted_accounts);

-- Run history. run_events go with their runs through the cascade.
delete from gateway_tokens
  where run_id in (select id from runs where installation_id in (select installation_id from deleted_installations));
delete from runs where installation_id in (select installation_id from deleted_installations);

delete from installations_map where installation_id in (select installation_id from deleted_installations);
delete from account_credentials where lower(account_login) in (select login from deleted_accounts);
delete from account_codex_credentials where lower(account_login) in (select login from deleted_accounts);
delete from account_fly where lower(account_login) in (select login from deleted_accounts);
delete from account_triggers where lower(account_login) in (select login from deleted_accounts);
delete from repo_settings where lower(account_login) in (select login from deleted_accounts);
delete from alerts where lower(account) in (select login from deleted_accounts);
delete from activity where lower(account) in (select login from deleted_accounts);
delete from accounts where lower(login) in (select login from deleted_accounts);

-- In-app deletion and the terms consent gate were removed.
alter table accounts drop column if exists deleted_at;
alter table accounts drop column if exists terms_accepted_at;
alter table accounts drop column if exists terms_version;
