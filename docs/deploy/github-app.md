# Create the GitHub App

quellbot talks to GitHub as a GitHub App that you own. Your server creates it for you: on first boot it serves a setup page that sends GitHub a complete App manifest (name, permissions, events, webhook and sign-in URLs), you confirm on GitHub, and the page hands back the six values your server needs.

This page covers that flow step by step, who the instance serves and who may sign in, what each permission and event is for, where the credentials go, why the server shows them instead of saving them, and how to create the App by hand if you prefer.

## Before you start

- **A running quellbot server** that you can open in a browser, with `PUBLIC_URL` set to the address GitHub will use to reach it. On first boot that is all it needs: no App, no database rows, nothing else. See [Quickstart](/start/quickstart), [Fly.io](/deploy/fly) or [Docker](/deploy/docker).
- **An `https` `PUBLIC_URL`**, ideally. GitHub delivers webhooks to the URL in the App, and that URL is built from `PUBLIC_URL`. If you change the address later, see [When the address changes](#when-the-address-changes).
- **Owner rights** on the GitHub account or organisation that will own the App. For an organisation you must be an organisation owner (or a GitHub App manager).

::: tip One App per server
Each quellbot server has its own App, and the App points at that one server. To run a second instance (a staging server, say), create a second App from that server's setup page.
:::

## The flow at a glance

```mermaid
sequenceDiagram
  autonumber
  actor You
  participant Q as Your quellbot<br/>server
  participant GH as GitHub

  You->>Q: open PUBLIC_URL
  Q-->>You: setup page (no App yet)
  You->>GH: Create the App on GitHub<br/>(form posts the manifest)
  GH-->>You: review name and permissions
  You->>GH: Create GitHub App
  GH-->>Q: redirect with a one-time code
  Q->>GH: exchange the code
  GH-->>Q: App id, private key,<br/>webhook secret, OAuth client
  Q-->>You: the values, shown once
  You->>Q: put them in the environment, restart
  Note over Q: setup page closes for good
```

## Step by step

### 1. Open the setup page

Start the server with none of the App settings set: no `GITHUB_APP_ID`, no private key and no `GITHUB_WEBHOOK_SECRET`. It then starts in **setup mode** (everything else, such as `PUBLIC_URL`, `DATABASE_URL` and `SECRET_KEY`, is still required) and logs where to go:

```text
warn [boot] no GitHub App is configured yet: open https://quellbot.example.com/setup/github-app to create one, then set the values it shows
```

Open `PUBLIC_URL` in a browser. A server without an App sends `/` to `/setup/github-app`; the sign-in page links there too. Setting only some of the App settings is not setup mode: the server refuses to start and names the ones missing.

![The first-boot setup page: owner and name fields on the left, the permissions the App asks for on the right](/screenshots/setup-github-app.png)

The page shows:

- **Owner.** Leave it empty to create the App on your personal account, or type an organisation's login to create it there. Press **Update** to apply it; the page then posts to that organisation's settings.
- **App name.** Names are unique across all of GitHub, so plain `quellbot` is taken. The page suggests one from your organisation or your server's host name, for example `acme-quellbot`. The name becomes the App's slug, and the slug is what people type to mention it: `@acme-quellbot`.
- **Where GitHub will call**: the webhook URL, the sign-in callback and the address GitHub returns you to, all built from `PUBLIC_URL`. Check them now. If they show `http://localhost`, stop and set `PUBLIC_URL` first.
- On the right, **every permission and event** the App will ask for, with what each is for.

### 2. Create it on GitHub

Press **Create the App on GitHub**. Your browser posts the manifest to GitHub, which shows its own *Create GitHub App* page, pre-filled. Review it and press **Create GitHub App for &lt;owner&gt;**.

GitHub sends you back to `PUBLIC_URL/setup/github-app/callback` with a one-time code. The server exchanges it for the new App's credentials. The code works once, within an hour, and only in the browser that started the flow.

### 3. Copy the values into the server's environment

The next page shows the credentials, once, in two forms:

![The page after GitHub returns: the six values as an env file block and as a fly secrets command](/screenshots/setup-github-app-done.png)

```ini [.env]
GITHUB_APP_ID=123456
GITHUB_APP_SLUG=acme-quellbot
GITHUB_APP_CLIENT_ID=<the client ID the page shows>
GITHUB_OAUTH_CLIENT_SECRET=<the client secret the page shows>
GITHUB_WEBHOOK_SECRET=<the webhook secret the page shows>
GITHUB_APP_PRIVATE_KEY=<the private key the page shows, on one line>
```

| Variable | What it is |
| --- | --- |
| `GITHUB_APP_ID` | The App's numeric id. With the private key, it is how the server signs in as the App. |
| `GITHUB_APP_SLUG` | The App's URL name. The server answers `@<slug>` mentions and builds the install link from it. |
| `GITHUB_APP_CLIENT_ID` | The App's OAuth client id, for console sign-in. |
| `GITHUB_OAUTH_CLIENT_SECRET` | The matching client secret. |
| `GITHUB_WEBHOOK_SECRET` | GitHub signs every webhook with it; the server rejects any delivery whose signature does not match. |
| `GITHUB_APP_PRIVATE_KEY` | The App's private key, folded onto one line with literal `\n`. The server unfolds it. You can also keep the PEM in a file and point `GITHUB_APP_PRIVATE_KEY_PATH` at it. |

Put them where your deployment reads its settings:

::: code-group

```sh [Docker Compose]
# Paste the block into .env, next to PUBLIC_URL and SECRET_KEY, then:
chmod 600 .env
docker compose up -d
```

```sh [Fly.io]
# The page prints this command with your values filled in.
fly secrets set -a <your-app> \
  GITHUB_APP_ID='123456' \
  GITHUB_APP_SLUG='acme-quellbot' \
  GITHUB_APP_CLIENT_ID='<client ID>' \
  GITHUB_OAUTH_CLIENT_SECRET='<client secret>' \
  GITHUB_WEBHOOK_SECRET='<webhook secret>' \
  GITHUB_APP_PRIVATE_KEY='<the private key, as the page prints it>'
# Setting secrets restarts the app.
```

```sh [pnpm dev]
# From a checkout: the server reads .env in the working directory.
pnpm dev
```

:::

Once the server restarts with an App configured, both setup pages answer `404` and `/` goes to the console. Also set [`ALLOWED_OWNERS`](#who-your-instance-serves) now if the instance should serve more than the account that owns the App.

### 4. Install the App

Open `https://github.com/apps/<slug>/installations/new` (the setup page links it) and choose the repositories quellbot may work on. You can change the selection on GitHub at any time. The App is private, so only its owner account can install it: an organisation-owned App installs on that organisation.

### 5. Check it

Run the doctor. It signs in as the App and compares it against what quellbot needs:

```sh
docker compose exec quellbot node src/cli/quellbot.ts doctor   # Docker Compose
fly ssh console -a <your-app> -C "node /app/src/cli/quellbot.ts doctor"   # Fly.io
```

See [Check a deployment](/deploy/doctor) for every check it runs.

## Who your instance serves

One quellbot instance serves one team. Every GitHub user or organisation the App is installed on becomes an **installation account** with its own settings, but the server only works for the accounts it serves:

- Set `ALLOWED_OWNERS` to a comma-separated list of the organisation and user logins to serve, for example `ALLOWED_OWNERS=acme,acme-labs,octocat`. Case does not matter.
- Leave it unset and the instance serves only the account that owns the GitHub App, which the server reads from the App's own metadata at boot. That is right for an App registered under your organisation (or your personal account) and installed only there.

```mermaid
flowchart LR
  W[webhook from an<br/>installation] --> Q{owner served?}
  Q -- "in ALLOWED_OWNERS,<br/>or the App owner" --> R[work runs]
  Q -- no --> I[answered, logged,<br/>nothing runs]
```

The boot log names the accounts being served (`serving accounts: @acme`). A webhook from an installation whose owner is not served is answered, logged with the owner's login, and ignored. Making the App private (installable only on the account that owns it, as the setup page does) is the simplest way to stop strangers installing it; `ALLOWED_OWNERS` is what makes the server itself refuse them. The doctor's **Served accounts** check lists any installation the instance ignores.

A private App can only be installed on the account that owns it. To serve several accounts, say an organisation and a few personal accounts, make the App public on its settings page (**Advanced, Make public**) and list them all in `ALLOWED_OWNERS`; anyone else who installs it gets nothing.

## Sign-in for your team

This is how sign-in works. For adding and removing people, see [Manage your team](/deploy/team).

People sign in to the console with GitHub OAuth, using the App's own client ID and the client secret the setup page printed (`GITHUB_APP_CLIENT_ID` and `GITHUB_OAUTH_CLIENT_SECRET`), or a separate OAuth app (`GITHUB_OAUTH_CLIENT_ID`). Either way the callback URL is `https://<your server>/auth/github/callback`.

Who may sign in follows from the served accounts:

| Account | Who can sign in | What the App needs |
| --- | --- | --- |
| An organisation | Any member of the organisation | Installed on the organisation, with the organisation permission **Members: read** (the setup page asks for it) |
| A personal account | Its owner | Nothing more; the owner can sign in before installing |

quellbot checks organisation membership with the installation's own token (`GET /orgs/{org}/members/{user}`), so it never stores a person's GitHub token, and checks again every five minutes. If the App lacks **Members: read**, no member of that organisation can sign in and the server log says why; add the permission on the App's settings page and accept the change on the organisation's installation.

## What the App may do

The setup page and the doctor read the same list (`src/adapters/github/app-manifest.ts`), so they cannot disagree. Each permission is the least that some feature needs, and they are the **server's** permissions: a runner never holds them. Each run gets a token narrowed to `contents: read` on the one repository it works on, and posts its changes back for the server to put through the policy gate before any branch moves.

| Permission | Level | Used for |
| --- | --- | --- |
| Contents | Read and write | Reading code and `.github/quellbot.yml`, comparing commits, listing releases, and, after the policy gate passes, committing a build's changes to its own `quellbot/` branch (and deleting the branch afterwards) |
| Issues | Read and write | The 👀 reaction, plan and progress comments, triage labels |
| Pull requests | Read and write | Opening the pull request for a build, reviews and inline comments, replies, resolving fixed review threads |
| Checks | Read | Naming the failing checks a review leads with |
| Actions | Read | Reading failed jobs and their logs for [CI triage](/use/ci-triage) |
| Metadata | Read | Basic repository data, and checking that whoever triggers a run has write access. GitHub requires it for every App |
| Members (organisation) | Read | Console sign-in for an organisation's members (see [Sign-in for your team](#sign-in-for-your-team)) |
| Email addresses (account) | Read | The signed-in user's verified address, for optional [alert email](/use/budgets). Without it, alerts go to the public profile address, if any |

It deliberately does **not** ask for **Workflows**. Without that permission GitHub itself refuses any change to `.github/workflows/`, which backs up quellbot's own rule never to edit CI. It also never asks for Administration, so it cannot change branch protection or merge settings.

| Event | Starts |
| --- | --- |
| `issues` | A plan and build when a new issue carries a trigger slug; [issue labels](/use/issue-labels) |
| `issue_comment` | `/build`, `/review`, `/explain`, and [replies](/use/replies) to `@<slug>` mentions |
| `pull_request` | [PR review](/use/pr-review) on open, ready and push; recording whether quellbot's own pull requests were merged |
| `pull_request_review_comment` | Replies to `@<slug>` in a review thread |
| `release` | [Release notes](/use/release-notes) when a release is published |
| `workflow_run` | [CI triage](/use/ci-triage) when an Actions run fails |

## Why the credentials are shown, not saved

The setup page has to work before anyone can sign in (sign-in itself needs the App), so it is open to anyone who can reach the server during first boot. If the callback **saved** what GitHub returned, whoever finished the flow first could wire an App they own into your server, with a webhook secret and sign-in client they control. Because it only **shows** them, finishing the flow changes nothing on the server. The values only count once someone who can already set the server's environment puts them there.

The other safeguards:

- **It only works while no App is configured.** Settings are read at boot, so the moment a restart picks up `GITHUB_APP_ID` and a private key, both pages answer `404`.
- **The return trip is bound to your browser.** The page sets a random `state` in a short-lived cookie and sends it to GitHub; the callback refuses a code unless the `state` matches. Without this, someone could send you a link carrying a code for *their* App and have you paste their credentials into your server.
- **Nothing is cached or logged.** Both pages are served `Cache-Control: no-store`, and the server log records only the new App's slug and id.
- **Only this page may post to GitHub.** Every other console page forbids forms that post anywhere but the server itself.

::: warning Keep the private key secret
Anyone with the private key and the App id can act as the App on every repository it is installed on. Store it only in your secret store (Fly secrets, a `chmod 600` env file), never in git. If it leaks, open the App's settings on GitHub, generate a new key, deploy it, then delete the old one.
:::

## Create the App by hand

If you would rather click through GitHub's form yourself, go to **Settings, Developer settings, GitHub Apps, New GitHub App** (for an organisation: the organisation's settings) and set:

| Field | Value |
| --- | --- |
| GitHub App name | Any unique name, for example `acme-quellbot` |
| Homepage URL | Your `PUBLIC_URL` |
| Callback URL | `PUBLIC_URL/auth/github/callback` |
| Webhook URL | `PUBLIC_URL/webhooks/github`, active |
| Webhook secret | `openssl rand -hex 32` |
| Permissions | As in [the table above](#what-the-app-may-do) |
| Subscribe to events | Issues, Issue comment, Pull request, Pull request review comment, Release, Workflow run |
| Where can this GitHub App be installed? | Only on this account |

Then generate a private key and a client secret on the App's page, and set the six variables from [step 3](#_3-copy-the-values-into-the-server-s-environment) yourself.

## When the address changes

The App holds three URLs built from `PUBLIC_URL`. If you move quellbot to a new domain, update all three on the App's settings page on GitHub, then change `PUBLIC_URL` and restart:

- **Homepage URL** to the new address.
- **Callback URL** to `https://<new-address>/auth/github/callback`.
- **Webhook URL** (under Webhook) to `https://<new-address>/webhooks/github`.

The doctor's **Webhook URL** check fails until they match. See [Domains and HTTPS](/deploy/domains).

::: check
1. `/` on your server opens the console sign-in, not the setup page.
2. **Continue with GitHub** signs you in.
3. `quellbot doctor` shows **PASS** for **Credentials**, **Permissions**, **Events**, **Installations** and **Webhook URL**.
4. Open an issue in an installed repository. GitHub's **Advanced** tab on the App's settings page lists a delivery with a green tick, and the doctor's **Recent deliveries** check passes.
:::

::: trouble
**The setup page answers `{"error":"not_found"}`.** The server already has an App configured (`GITHUB_APP_ID` and a private key are set), so the page is closed. To start over, remove those variables and restart.

**"This link did not start here".** GitHub sent back a code this browser did not ask for: the flow was started in another browser or profile, cookies are blocked for the server, or more than an hour passed. Start again from the same browser.

**"GitHub did not hand over the App".** The App may exist on GitHub, but its credentials could not be fetched. Each code works once: a page reload after success, or a second tab, uses it up. Delete the half-made App under **Settings, Developer settings, GitHub Apps** and start again.

**GitHub says the name is already taken.** Change **App name** on the setup page, press **Update**, then create again.

**The App was created on the wrong account.** Delete it on GitHub, enter the right owner on the setup page, and start again.

**GitHub returned no webhook secret.** The page says so. Set a secret under the App's **Webhook** settings and the same value as `GITHUB_WEBHOOK_SECRET`.

**The server will not start after you paste the key.** The value must be the whole PEM on one line with literal `\n` (exactly as the page prints it), with no quotes around it in `.env`. Or save the PEM to a file and set `GITHUB_APP_PRIVATE_KEY_PATH`.

**Sign-in fails with "redirect_uri is not associated with this application".** The App's **Callback URL** does not match `PUBLIC_URL/auth/github/callback`. Update it on GitHub; see [When the address changes](#when-the-address-changes).
:::
