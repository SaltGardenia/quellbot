-- quellbot's database schema, as one clean starting point.
--
-- Applied once by the migration runner (src/db/migrate.ts), in a transaction,
-- and recorded in schema_migrations. Tables are declared in dependency order so
-- the file is correct on an empty database in a single pass. Works on any
-- Postgres 14+ (local docker, Neon, Supabase, RDS, ...).
--
-- Every statement uses `if not exists` so the one-time legacy baseline
-- (src/db/legacy-baseline.sql) can lay this file over a database built by the
-- old boot-time schema.sql. Later changes go in new numbered files
-- (0002_..., 0003_...), never in edits to this one.

-- ---------- webhook deliveries and triggers ----------

-- One row per GitHub delivery id, so a replayed delivery produces one run.
create table if not exists trigger_deliveries (
  delivery_guid text primary key,
  claimed_at    timestamptz not null default now()
);

create table if not exists trigger_events (
  id               bigserial primary key,
  delivery_guid    text,
  repo_id          bigint not null,
  issue_number     int not null,
  source           text not null,
  actor_id         bigint not null,
  actor_login      text not null,
  actor_permission text,
  guidance         text,
  verdict          text not null,
  refusal_detail   text,
  run_id           uuid,
  received_at      timestamptz not null default now()
);

-- ---------- runs ----------

create table if not exists runs (
  id                  uuid primary key default gen_random_uuid(),
  installation_id     bigint not null,
  repo_id             bigint not null,
  issue_number        int not null,
  trigger_event_id    text not null default '',
  status              text not null default 'queued',
  sub_phase           text,
  base_branch         text not null,
  base_sha            text,
  branch_name         text,
  head_sha            text,
  pr_number           int,
  progress_comment_id bigint,
  model               text not null,
  budget_cents        int not null,
  cost_cents          int not null default 0,
  timeout_s           int not null,
  policy_verdict      jsonb,
  report              jsonb,
  error_code          text,
  abort_reason        text,
  superseded_by       uuid,
  created_at          timestamptz not null default now(),
  finished_at         timestamptz,
  -- What became of the pull request a run opened. `status` records that the
  -- run ENDED in a pull request and is never revisited; this is the mutable
  -- half, kept current by the `pull_request` webhook. 'open' is the safe
  -- default: a genuinely open PR must never be hidden by a default.
  pr_state            text not null default 'open',
  pr_state_at         timestamptz
);

-- One active run per (repo, issue).
create unique index if not exists runs_one_active
  on runs (repo_id, issue_number)
  where status in ('queued','preparing','running','policy_check','publishing');

create index if not exists runs_by_installation on runs (installation_id, created_at desc);
-- Console feed: every per-account run read is keyset-paginated by
-- (created_at desc, id desc) within the installations an account owns.
create index if not exists runs_feed_idx on runs (installation_id, created_at desc, id desc);
-- The Active / Blocked chips narrow by status before the same keyset.
create index if not exists runs_feed_status_idx on runs (installation_id, status, created_at desc, id desc);
-- Month-to-date spend is attributed by when a run FINISHED.
create index if not exists runs_finished_idx on runs (installation_id, finished_at desc);
-- The Overview's "waiting on your review" list narrows by status and pr_state
-- before the same keyset.
create index if not exists runs_waiting_idx on runs (installation_id, status, pr_state, created_at desc, id desc);
-- The pull_request webhook addresses a row as (installation, repo, pr number).
create index if not exists runs_pr_lookup_idx on runs (installation_id, repo_id, pr_number);

create table if not exists run_events (
  id     bigserial primary key,
  run_id uuid not null references runs(id) on delete cascade,
  ts     timestamptz not null default now(),
  kind   text not null,
  detail jsonb not null default '{}'
);

-- Per-run model gateway tokens (stored hashed) and their budget.
create table if not exists gateway_tokens (
  token_hash   bytea primary key,
  run_id       uuid not null,
  budget_cents int not null,
  spent_cents  int not null default 0,
  call_count   int not null default 0,
  revoked      boolean not null default false,
  expires_at   timestamptz not null
);

create table if not exists counters (
  day   date not null,
  name  text not null,
  value bigint not null default 0,
  primary key (day, name)
);

-- Durable repo id -> "owner/repo" cache, so PR links survive restarts.
create table if not exists repo_names (
  repo_id   bigint primary key,
  full_name text not null
);

-- ---------- accounts and their settings ----------

create table if not exists accounts (
  login                   text primary key,
  created_at              timestamptz not null default now(),
  deleted_at              timestamptz,
  email                   text,
  default_model           text,
  default_lane            text,
  codex_model             text,
  codex_effort            text,
  pr_review_on            boolean not null default true,
  pr_review_max_adds      int not null default 7000,
  ci_triage_on            boolean not null default true,
  monthly_cap_cents       int,
  max_model_calls_per_run int,
  -- Null means "never accepted" / "never sent".
  terms_accepted_at       timestamptz,
  terms_version           text,
  welcome_email_at        timestamptz,
  first_result_email_at   timestamptz
);

-- Which account owns a GitHub App installation.
create table if not exists installations_map (
  installation_id bigint primary key,
  account_login   text not null
);

-- Claude-lane credential, encrypted with SECRET_KEY.
create table if not exists account_credentials (
  account_login text primary key,
  kind          text not null,
  ciphertext    text not null,
  last_four     text not null,
  updated_at    timestamptz not null default now()
);

-- Codex-lane credential, kept separate from the Claude one. The ChatGPT
-- subscription chain rotates its refresh token on every use: refreshed_at is
-- observability, rejected_at latches a permanent invalid_grant so a spent
-- chain is not retried on every run.
create table if not exists account_codex_credentials (
  account_login text primary key,
  kind          text not null,
  ciphertext    text not null,
  last_four     text,
  updated_at    timestamptz not null default now(),
  refreshed_at  timestamptz,
  rejected_at   timestamptz
);

-- The account's own Fly runner.
create table if not exists account_fly (
  account_login        text primary key,
  api_token_ciphertext text not null,
  app                  text not null,
  image                text not null,
  last_four            text not null,
  updated_at           timestamptz not null default now()
);

-- Per-account trigger defaults, overridden per repo. slugs is a JSON array.
create table if not exists account_triggers (
  account_login text primary key,
  slug_on       boolean not null default true,
  slugs         text,
  auto_build    boolean,
  labeling_on   boolean,
  updated_at    timestamptz not null default now()
);

create table if not exists repo_settings (
  repo_full_name           text primary key,
  -- Which account configured this repo.
  account_login            text,
  enabled                  boolean not null default true,
  model_tier               text,
  -- Full model id override per lane: a model only means anything on its own
  -- lane, so the codex one is stored apart from the claude one.
  model                    text,
  codex_model              text,
  lane                     text,
  effort                   text,
  cred_kind                text,
  cred_ciphertext          text,
  cred_last_four           text,
  fly_api_token_ciphertext text,
  fly_app                  text,
  fly_image                text,
  fly_last_four            text,
  env                      jsonb,
  -- Per-repo trigger overrides: a JSON array of slugs, and whether a posted
  -- plan is built straight away or waits for /build.
  trigger_slugs            text,
  auto_build               boolean
);

-- ---------- alerts and activity ----------

create table if not exists alerts (
  id            bigserial primary key,
  account       text not null,
  type          text not null,
  message       text not null,
  repo          text,
  run_id        text,
  created_at    timestamptz not null default now(),
  read_at       timestamptz,
  email_sent_at timestamptz
);
create index if not exists alerts_account_created_idx on alerts (account, created_at desc);

create table if not exists activity (
  id         bigserial primary key,
  account    text not null,
  repo       text not null,
  kind       text not null,
  ref        text not null,
  pr_number  int,
  cost_cents int not null default 0,
  model      text not null,
  note       text not null,
  url        text,
  created_at timestamptz not null default now()
);
create index if not exists activity_account_created_idx on activity (account, created_at desc);
-- The activity half of the console feed, keyset-paginated like runs.
create index if not exists activity_feed_idx on activity (account, created_at desc, id desc);
create index if not exists activity_feed_kind_idx on activity (account, kind, created_at desc, id desc);
