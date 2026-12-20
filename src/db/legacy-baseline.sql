-- One-time bridge from the old boot-time schema.sql to the numbered migrations.
--
-- Before numbered migrations, every boot re-applied one accreted schema.sql and
-- skipped any statement that failed, so an existing database can carry any
-- subset of its historical `alter table` statements. The runner applies this
-- file exactly once, only when schema_migrations records nothing yet but the
-- old tables exist, and in the same transaction it then applies
-- 0001_initial.sql (whose `if not exists` statements fill in any missing
-- table or index) and records both. The result has exactly the shape of a
-- fresh database.
--
-- Every statement is defensive (`if exists` / `if not exists`). Data in kept
-- columns is untouched. Only columns and tables nothing reads any more are
-- dropped, after folding the one legacy value that is still honoured.
--
-- Never edit this file to change the schema: add a numbered migration instead.

-- ---------- 1. columns the old file added with `alter table` ----------

alter table if exists runs add column if not exists pr_state text not null default 'open';
alter table if exists runs add column if not exists pr_state_at timestamptz;

alter table if exists accounts add column if not exists deleted_at timestamptz;
alter table if exists accounts add column if not exists email text;
alter table if exists accounts add column if not exists default_model text;
alter table if exists accounts add column if not exists default_lane text;
alter table if exists accounts add column if not exists codex_model text;
alter table if exists accounts add column if not exists codex_effort text;
alter table if exists accounts add column if not exists pr_review_on boolean not null default true;
alter table if exists accounts add column if not exists pr_review_max_adds int not null default 7000;
alter table if exists accounts add column if not exists ci_triage_on boolean not null default true;
alter table if exists accounts add column if not exists monthly_cap_cents int;
alter table if exists accounts add column if not exists max_model_calls_per_run int;
alter table if exists accounts add column if not exists terms_accepted_at timestamptz;
alter table if exists accounts add column if not exists terms_version text;
alter table if exists accounts add column if not exists welcome_email_at timestamptz;
alter table if exists accounts add column if not exists first_result_email_at timestamptz;

alter table if exists account_codex_credentials add column if not exists refreshed_at timestamptz;
alter table if exists account_codex_credentials add column if not exists rejected_at timestamptz;

alter table if exists account_triggers add column if not exists slugs text;
alter table if exists account_triggers add column if not exists auto_build boolean;
alter table if exists account_triggers add column if not exists labeling_on boolean;

alter table if exists repo_settings add column if not exists account_login text;
alter table if exists repo_settings add column if not exists enabled boolean not null default true;
alter table if exists repo_settings add column if not exists model text;
alter table if exists repo_settings add column if not exists codex_model text;
alter table if exists repo_settings add column if not exists lane text;
alter table if exists repo_settings add column if not exists effort text;
alter table if exists repo_settings add column if not exists trigger_slugs text;
alter table if exists repo_settings add column if not exists auto_build boolean;

-- ---------- 2. fold the single-slug columns into the slug lists ----------
-- A row written before slug lists existed carries one `slug` (account) or
-- `trigger_slug` (repo) and an empty list. The app used to read the single
-- value as a one-entry list; write that list now so the row keeps the trigger
-- it had once the old column is gone.

do $$
begin
  if exists (select 1 from information_schema.columns
             where table_schema = current_schema() and table_name = 'account_triggers' and column_name = 'slug') then
    update account_triggers set slugs = json_build_array(slug)::text
      where (slugs is null or btrim(slugs) in ('', '[]')) and coalesce(slug, '') <> '';
  end if;
  if exists (select 1 from information_schema.columns
             where table_schema = current_schema() and table_name = 'repo_settings' and column_name = 'trigger_slug') then
    update repo_settings set trigger_slugs = json_build_array(trigger_slug)::text
      where (trigger_slugs is null or btrim(trigger_slugs) in ('', '[]')) and coalesce(trigger_slug, '') <> '';
  end if;
end
$$;

-- ---------- 3. drop what nothing reads ----------

-- Invitations were removed.
drop table if exists invites;
drop table if exists email_invites;

-- The operator console (admin role) and invitations (who invited whom) were
-- removed.
alter table if exists accounts drop column if exists role;
alter table if exists accounts drop column if exists invited_by;
-- The per-run cap stopped being an account setting.
alter table if exists accounts drop column if exists per_run_cap_cents;
-- Payments and billing plans were removed.
alter table if exists accounts drop column if exists dodo_customer_id;
alter table if exists accounts drop column if exists dodo_subscription_id;
alter table if exists accounts drop column if exists subscription_status;
alter table if exists accounts drop column if exists subscription_renews_at;
alter table if exists accounts drop column if exists subscription_event_at;
alter table if exists accounts drop column if exists plan_id;

-- The per-repo budget override went with the per-run cap; the label and
-- command triggers were replaced by slug lists.
alter table if exists repo_settings drop column if exists budget_cents;
alter table if exists repo_settings drop column if exists trigger_label;
alter table if exists repo_settings drop column if exists trigger_slug;
alter table if exists repo_settings drop column if exists trigger_command;

alter table if exists account_triggers drop column if exists label_on;
alter table if exists account_triggers drop column if exists label;
alter table if exists account_triggers drop column if exists slug;
alter table if exists account_triggers drop column if exists command_on;
alter table if exists account_triggers drop column if exists command;

-- Deployment-wide "recent" indexes that only served the operator console.
drop index if exists runs_recent_idx;
drop index if exists runs_status_recent_idx;
drop index if exists activity_recent_idx;
drop index if exists accounts_created_idx;
