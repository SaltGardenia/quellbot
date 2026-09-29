-- Test fixture: the boot-time schema.sql as it last stood before numbered
-- migrations (commit 790be87). Frozen: test/pg.integration.test.ts builds a
-- legacy database from it to prove src/db/legacy-baseline.sql. Do not edit.

-- quellbot persistence schema. Idempotent; safe to run repeatedly.
-- Works on any Postgres 14+ (local docker, Supabase, RDS, ...).

-- ---------- runs & triggers ----------
create table if not exists trigger_deliveries (
  delivery_guid text primary key,
  claimed_at    timestamptz not null default now()
);

create table if not exists trigger_events (
  id              bigserial primary key,
  delivery_guid   text,
  repo_id         bigint not null,
  issue_number    int not null,
  source          text not null,
  actor_id        bigint not null,
  actor_login     text not null,
  actor_permission text,
  guidance        text,
  verdict         text not null,
  refusal_detail  text,
  run_id          uuid,
  received_at     timestamptz not null default now()
);

create table if not exists runs (
  id            uuid primary key default gen_random_uuid(),
  installation_id bigint not null,
  repo_id       bigint not null,
  issue_number  int not null,
  trigger_event_id text not null default '',
  status        text not null default 'queued',
  sub_phase     text,
  base_branch   text not null,
  base_sha      text,
  branch_name   text,
  head_sha      text,
  pr_number     int,
  progress_comment_id bigint,
  model         text not null,
  budget_cents  int not null,
  cost_cents    int not null default 0,
  timeout_s     int not null,
  policy_verdict jsonb,
  report        jsonb,
  error_code    text,
  abort_reason  text,
  superseded_by uuid,
  created_at    timestamptz not null default now(),
  finished_at   timestamptz
);

-- one active run per (repo, issue)
create unique index if not exists runs_one_active
  on runs (repo_id, issue_number)
  where status in ('queued','preparing','running','policy_check','publishing');

create index if not exists runs_by_installation on runs (installation_id, created_at desc);

-- Console feed. Every per-account run read is keyset-paginated by
-- (created_at desc, id desc) within the installations an account owns, so the
-- id has to be in the index or the sort spills to a scan on a busy tenant.
create index if not exists runs_feed_idx on runs (installation_id, created_at desc, id desc);
-- The Active / Blocked chips narrow by status before the same keyset.
create index if not exists runs_feed_status_idx on runs (installation_id, status, created_at desc, id desc);
-- Month-to-date spend is attributed by when a run FINISHED (monthlySpend and
-- the console's spend aggregate both read it this way), which the created_at
-- indexes above cannot serve.
create index if not exists runs_finished_idx on runs (installation_id, finished_at desc);

-- What became of the pull request a run opened. `status` records that the run
-- ENDED in a pull request and is never revisited, so on its own it kept listing
-- PRs that were merged or closed days ago as still waiting on a review. This is
-- the mutable half: kept current by the `pull_request` webhook and re-checked
-- against GitHub for the handful of rows the Overview renders. 'open' is the
-- right reading for every existing row - nothing has told us otherwise yet, and
-- a genuinely open PR must never be hidden by a default.
-- (These alters sit AFTER `create table runs` on purpose: this file is applied
-- top to bottom, so an alter above its table would fail on a fresh database.)
alter table runs add column if not exists pr_state text not null default 'open';
alter table runs add column if not exists pr_state_at timestamptz;
-- The Overview's "waiting on your review" list and the tile beside it narrow by
-- installation + status + pr_state before the same (created_at, id) keyset, so
-- the filter stays an index seek rather than a scan over every run that ever
-- opened a pull request.
create index if not exists runs_waiting_idx on runs (installation_id, status, pr_state, created_at desc, id desc);
-- The webhook and the lazy re-check both address a row as (installation, repo,
-- pr number); without this they would scan the installation's whole history.
create index if not exists runs_pr_lookup_idx on runs (installation_id, repo_id, pr_number);

create table if not exists run_events (
  id      bigserial primary key,
  run_id  uuid not null references runs(id) on delete cascade,
  ts      timestamptz not null default now(),
  kind    text not null,
  detail  jsonb not null default '{}'
);

create table if not exists gateway_tokens (
  token_hash  bytea primary key,
  run_id      uuid not null,
  budget_cents int not null,
  spent_cents int not null default 0,
  call_count  int not null default 0,
  revoked     boolean not null default false,
  expires_at  timestamptz not null
);

create table if not exists counters (
  day   date not null,
  name  text not null,
  value bigint not null default 0,
  primary key (day, name)
);

-- durable repo id -> "owner/repo" cache (so PR links survive restarts)
create table if not exists repo_names (
  repo_id   bigint primary key,
  full_name text not null
);

-- ---------- multi-tenant ----------
-- Unused: invitations were removed and nothing reads or writes this table.
-- Kept because this file only ever adds; drop it in a deliberate cleanup.
create table if not exists invites (
  login text primary key,
  invited_by text,
  invited_at timestamptz not null default now()
);

create table if not exists accounts (
  login text primary key,
  invited_by text,
  created_at timestamptz not null default now()
);
alter table accounts add column if not exists role text;
alter table accounts add column if not exists deleted_at timestamptz;
alter table accounts add column if not exists email text;
alter table accounts add column if not exists default_model text;
alter table accounts add column if not exists pr_review_on boolean not null default true;
alter table accounts add column if not exists pr_review_max_adds int not null default 7000;
alter table accounts add column if not exists ci_triage_on boolean not null default true;
alter table accounts add column if not exists monthly_cap_cents int;
-- Unused: the per-run cap stopped being an account setting; the per-run bound
-- is a deployment safety limit now and nothing reads or writes this column.
-- Kept because this file only ever adds; drop it in a deliberate cleanup.
alter table accounts add column if not exists per_run_cap_cents int;
alter table accounts add column if not exists max_model_calls_per_run int;
alter table accounts add column if not exists default_lane text;
alter table accounts add column if not exists codex_model text;
alter table accounts add column if not exists codex_effort text;
-- Feature 007: Terms/Privacy consent. Nullable and additive on purpose: existing
-- rows read as null, which means "never accepted", so they are prompted on their
-- next sign-in rather than silently grandfathered.
alter table accounts add column if not exists terms_accepted_at timestamptz;
alter table accounts add column if not exists terms_version text;
-- Billing (Dodo Payments). Nullable: an account with no row here is on the free
-- plan, which is also the correct reading for a self-hosted deployment that has
-- no Dodo configuration at all.
alter table accounts add column if not exists dodo_customer_id text;
alter table accounts add column if not exists dodo_subscription_id text;
alter table accounts add column if not exists subscription_status text;
alter table accounts add column if not exists subscription_renews_at timestamptz;
-- Lifecycle mail. Nullable timestamps rather than booleans: knowing WHEN a
-- welcome went out is worth having, and a null reads as "never sent", which is
-- the correct state for every existing row.
alter table accounts add column if not exists welcome_email_at timestamptz;
alter table accounts add column if not exists first_result_email_at timestamptz;
-- The provider timestamp of the subscription event that produced the current
-- status. Dodo retries and can deliver out of order, so without this a delayed
-- 'active' arriving after 'expired' would silently re-grant a cancelled plan.
alter table accounts add column if not exists subscription_event_at timestamptz;
-- Billing-period bookkeeping: 'pro' (monthly) or 'pro-yearly'. Display only,
-- never a gate. Nullable: rows from before this column read as monthly.
alter table accounts add column if not exists plan_id text;
alter table repo_settings add column if not exists lane text;
alter table repo_settings add column if not exists effort text;

-- Codex-lane credential (kept separate from the claude-lane account_credentials table).
create table if not exists account_codex_credentials (
  account_login text primary key,
  kind text not null,
  ciphertext text not null,
  last_four text,
  updated_at timestamptz not null default now()
);

-- Rotation bookkeeping for the ChatGPT subscription chain, whose refresh token
-- rotates on every use (feature 009). refreshed_at is observability;
-- rejected_at latches a permanent invalid_grant so we stop retrying a spent
-- chain on every run and can tell the user to reconnect.
alter table account_codex_credentials add column if not exists refreshed_at timestamptz;
alter table account_codex_credentials add column if not exists rejected_at timestamptz;

create table if not exists alerts (
  id bigserial primary key,
  account text not null,
  type text not null,
  message text not null,
  repo text,
  run_id text,
  created_at timestamptz not null default now(),
  read_at timestamptz,
  email_sent_at timestamptz
);
create index if not exists alerts_account_created_idx on alerts (account, created_at desc);

create table if not exists activity (
  id bigserial primary key,
  account text not null,
  repo text not null,
  kind text not null,
  ref text not null,
  pr_number int,
  cost_cents int not null default 0,
  model text not null,
  note text not null,
  url text,
  created_at timestamptz not null default now()
);
create index if not exists activity_account_created_idx on activity (account, created_at desc);
-- The activity half of the console feed, keyset-paginated the same way.
create index if not exists activity_feed_idx on activity (account, created_at desc, id desc);
create index if not exists activity_feed_kind_idx on activity (account, kind, created_at desc, id desc);

-- Unused: invitations were removed and nothing reads or writes this table.
-- Kept because this file only ever adds; drop it in a deliberate cleanup.
create table if not exists email_invites (
  email        text primary key,
  invited_by   text,
  status       text not null default 'pending',  -- pending | accepted | revoked
  github_login text,
  created_at   timestamptz not null default now(),
  accepted_at  timestamptz
);

create table if not exists installations_map (
  installation_id bigint primary key,
  account_login text not null
);

create table if not exists account_credentials (
  account_login text primary key,
  kind text not null,
  ciphertext text not null,
  last_four text not null,
  updated_at timestamptz not null default now()
);

create table if not exists account_fly (
  account_login text primary key,
  api_token_ciphertext text not null,
  app text not null,
  image text not null,
  last_four text not null,
  updated_at timestamptz not null default now()
);

create table if not exists repo_settings (
  repo_full_name text primary key,
  model_tier text,
  -- Unused: the per-repo per-run budget override was removed with the per-run
  -- cap and nothing reads or writes this column. Kept because this file only
  -- ever adds; drop it in a deliberate cleanup.
  budget_cents int,
  cred_kind text,
  cred_ciphertext text,
  cred_last_four text,
  fly_api_token_ciphertext text,
  fly_app text,
  fly_image text,
  fly_last_four text,
  env jsonb
);
-- per-account trigger defaults (each with an on/off switch); overridden per repo
create table if not exists account_triggers (
  account_login text primary key,
  label_on   boolean not null default true,  label   text not null default 'fix-me',
  slug_on    boolean not null default true,  slug    text not null default 'fix:',
  command_on boolean not null default true,  command text not null default '/fix',
  updated_at timestamptz not null default now()
);

-- per-repo trigger overrides (label / opening-slug / comment command)
alter table repo_settings add column if not exists trigger_label text;
alter table repo_settings add column if not exists trigger_slug text;
alter table repo_settings add column if not exists trigger_command text;
-- Feature 005: the fix-me label and the /fix command stopped being triggers, so
-- their columns are dead but left in place (dropping them would break a rollback
-- and they cost nothing). What replaced them: a slug LIST rather than one slug,
-- and auto_build, which decides whether a posted plan is implemented straight
-- away or waits for someone to reply /build.
alter table account_triggers add column if not exists slugs text;
alter table account_triggers add column if not exists auto_build boolean;
alter table account_triggers add column if not exists labeling_on boolean;
alter table repo_settings add column if not exists trigger_slugs text;
alter table repo_settings add column if not exists auto_build boolean;
-- which account configured this repo (for per-account listing in the dashboard)
alter table repo_settings add column if not exists account_login text;
-- explicit model id override for this repo (full model id, e.g. claude-opus-5)
alter table repo_settings add column if not exists model text;
-- Feature: a model only means anything on its own lane, so the codex model is
-- stored separately from the claude one (mixing them hands a Claude id to codex).
alter table repo_settings add column if not exists codex_model text;
alter table repo_settings add column if not exists enabled boolean not null default true;

-- ---------------------------------------------------------------------------
-- Admin console (deployment-wide reads).
--
-- Every other index on runs and activity leads with the tenant key
-- (installation_id / account), because every other read is scoped to one
-- account. The operator's console asks the opposite question, "what happened
-- across the whole deployment in the last N days", and none of those indexes
-- can serve it: a leading-column mismatch means a sequential scan whatever the
-- date predicate says. These four are the covering half of that question.
--
-- Appended at the end deliberately: this file is applied top to bottom, and an
-- index that names a table declared below it fails (see the note above the
-- repo_settings alters).
create index if not exists runs_recent_idx on runs (created_at desc);
create index if not exists runs_status_recent_idx on runs (status, created_at desc);
create index if not exists activity_recent_idx on activity (created_at desc);
create index if not exists accounts_created_idx on accounts (created_at desc);
