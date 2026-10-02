-- Settings belong to the installation account: the GitHub user or
-- organisation the App is installed on, keyed by its login in lower case.
--
-- Before this release an account was the login of the person who signed in.
-- quellbot only ever linked an installation to its own owner (the webhook
-- path linked the repository owner, the console the signed-in login it found
-- the installation under), so for a personal install the person and the
-- installation account are the same login and their rows carry over as they
-- are. What this migration fixes is everything that could still disagree:
--
--   1. Casing. Older releases wrote some logins as GitHub spells them
--      ("Alice") and others lowercased ("alice"); the new code only ever
--      looks rows up lowercased. Where both spellings exist for one table's
--      key, the most recently updated row wins.
--   2. Repository settings. A repository belongs to the installation that
--      can see it, which is its owner, whoever happened to save it.
--   3. Every installation owner gets an accounts row, so its settings have a
--      home the moment the console or a webhook first needs them.
--
-- Rows for a person who signed in but whose own account never had the App
-- installed are left alone: they are harmless, and become that account's
-- settings if it is ever served.

-- ---------- 1. one spelling per login ----------

-- accounts has no updated_at: keep the row already in lower case, else the
-- oldest one.
delete from accounts a using accounts b
  where lower(a.login) = lower(b.login) and a.login <> b.login
    and (a.login <> lower(a.login))
    and (b.login = lower(b.login) or b.created_at < a.created_at or (b.created_at = a.created_at and b.login < a.login));
update accounts set login = lower(login) where login <> lower(login);

delete from account_credentials a using account_credentials b
  where lower(a.account_login) = lower(b.account_login) and a.account_login <> b.account_login
    and (a.updated_at, a.account_login) < (b.updated_at, b.account_login);
update account_credentials set account_login = lower(account_login) where account_login <> lower(account_login);

delete from account_codex_credentials a using account_codex_credentials b
  where lower(a.account_login) = lower(b.account_login) and a.account_login <> b.account_login
    and (a.updated_at, a.account_login) < (b.updated_at, b.account_login);
update account_codex_credentials set account_login = lower(account_login) where account_login <> lower(account_login);

delete from account_fly a using account_fly b
  where lower(a.account_login) = lower(b.account_login) and a.account_login <> b.account_login
    and (a.updated_at, a.account_login) < (b.updated_at, b.account_login);
update account_fly set account_login = lower(account_login) where account_login <> lower(account_login);

delete from account_triggers a using account_triggers b
  where lower(a.account_login) = lower(b.account_login) and a.account_login <> b.account_login
    and (a.updated_at, a.account_login) < (b.updated_at, b.account_login);
update account_triggers set account_login = lower(account_login) where account_login <> lower(account_login);

update installations_map set account_login = lower(account_login) where account_login <> lower(account_login);
update alerts set account = lower(account) where account <> lower(account);
update activity set account = lower(account) where account <> lower(account);

-- ---------- 2. a repository belongs to its owner ----------

update repo_settings
  set account_login = lower(split_part(repo_full_name, '/', 1))
  where repo_full_name like '%/%'
    and account_login is distinct from lower(split_part(repo_full_name, '/', 1));

-- ---------- 3. every installation owner is an account ----------

insert into accounts (login)
  select distinct account_login from installations_map
  on conflict (login) do nothing;
