# The console

The console is the small web interface that comes with your quellbot server, at `/app` on your server's address. Your team signs in with GitHub to connect a model credential and a runner, choose which repositories quellbot works in and how, follow every run as it happens, and watch spend. This page is a tour of each screen.

Everything quellbot *does* happens on GitHub. The console is where you set it up and where you look when you want the whole picture: what is running, what is waiting on you, and what it cost.

## Sign in and connect

```mermaid
sequenceDiagram
  autonumber
  actor You
  participant CP as Control plane
  participant GH as GitHub
  participant CLI as quellbot-connect<br/>(your machine)
  participant P as Model provider

  You->>CP: open /app, sign in
  CP->>GH: OAuth
  GH-->>CP: login and email
  CP-->>You: session, Get started
  You->>CP: Connect Claude
  CP-->>You: code, 10 minutes
  You->>CLI: run the command
  CLI->>CLI: claude setup-token
  CLI->>CP: credential and code
  CP->>P: verify it live
  CP->>CP: encrypt, store
  CP-->>You: Connected
```

Sign-in uses the GitHub OAuth app configured on the server (see [Create the GitHub App](/deploy/github-app)).

### Who can sign in, and what they manage

Settings belong to an **installation account**: the GitHub organisation or user the App is installed on. Its model credentials, runner, lanes, triggers, budget and repository settings are shared by everyone who manages it, and its runs, spend and alerts are visible to all of them.

Your instance serves the accounts listed in `ALLOWED_OWNERS` on the server, or, when that is unset, only the account that owns the GitHub App (see [Who your instance serves](/deploy/github-app#who-your-instance-serves)). A person may sign in when they belong to one of those accounts:

- **An organisation**: any member of the organisation, once the App is installed there. quellbot asks GitHub whether the person is a member, which needs the App's organisation permission **Members: read**.
- **A personal account**: the person who owns it. They can sign in before installing the App, so the guided setup can walk them through it.

Anyone else who signs in with GitHub gets a page saying they have no access, and no session. Membership is checked again every few minutes, so someone removed from the organisation loses access without waiting for their session to end.

If you belong to more than one served account, for example your own and your organisation's, an **Account** picker in the sidebar switches between them (on a phone, use **Profile**). Each account is separate: switching shows that account's settings, runs and alerts, never a mix.

::: info An installation on an account the instance does not serve does nothing
GitHub lets anyone with access install your App on their account unless you made it private. Deliveries from an installation whose owner is not served are acknowledged, logged with the owner's login, and ignored: nothing is reviewed, built or labelled there.
:::

A connect code can be used up to three times within its 10 minutes, so one code connects Claude, Codex and Fly in one sitting. The credential is minted on your machine, verified against the provider before it is saved, and stored encrypted with the server's `SECRET_KEY`. See [The connect CLI](/connect/cli).

## The screens

The sidebar has these screens, in this order:

| Screen | What it is for |
| --- | --- |
| [Get started](#get-started) | The four setup steps, shown until they are all done |
| [Overview](#overview) | What is waiting on you, what is running, spend and health at a glance |
| [Runs](#runs) | Every plan, build, review, triage and reply, searchable |
| [Repositories](#repositories) | Which repositories quellbot works in, and per-repository overrides |
| [Usage & budget](#usage-budget) | This month's spend and the monthly cap |
| [Connections](#connections) | Model credentials, the default lane and model, the GitHub App, the Fly.io runner |
| [Triggers](#triggers) | What starts work, and which automatic features are on |
| [Alerts](#alerts) | Dead credentials, budget caps, rate limits and failed runs |

The account you are managing, at the bottom of the sidebar, opens **Profile**: the account, who you are signed in as, the deployment's address, the email alerts go to, and the other accounts you can switch to. The console has a light and a dark theme, and a search box at the top that searches runs and repositories.

### Get started

An account nobody has opened before lands here after sign-in. It walks through four steps, one at a time, each collapsing to a check mark when it is done:

1. **Install the GitHub App** on the repositories quellbot may work in.
2. **Connect a model**: Claude or Codex, with the connect command or by pasting a key on Connections.
3. **Connect your Fly.io runner**: paste a Fly access token or use `npx quellbot-connect fly`. If the server already has a runner configured, this step says it is provided by the deployment. On a server that uses the [Docker runner](/deploy/docker#the-docker-runner), the step is called **Runner** and is already done: runs start on the server's own Docker host, so there is nothing to connect.
4. **Fire your first run**: comment `/build` on an issue in a connected repository.

The step checks are live. If a Fly token verifies but the Fly organization has no payment method, the step says so, since Fly will not start machines without one.

### Overview

The home screen, at `/app`. Across the top, four tiles:

- **Waiting on you**: pull requests quellbot opened that are still open, with how many runs are in flight.
- **Runs, 30 days**: runs with a sparkline, and how many ended in a pull request, no fix, or a policy block.
- **Spend, 30 days**: against the monthly cap for an API key, or marked as subscription and not billed.
- **Connections**: whether the GitHub App, the runner and each model lane are healthy.

Below them, **Waiting on your review** lists each open pull request quellbot opened, linking straight to it on GitHub. A pull request that has been merged or closed leaves this list as soon as GitHub tells quellbot. Then **Live activity** (the latest runs of every kind), **Spend by repository** and **Model lanes**.

A banner at the top lists any setup step still missing: installing the App, connecting a model, or connecting a runner.

### Runs

Every piece of work quellbot did, newest first, grouped by day. Filter chips narrow it to **Active**, **Fixes**, **Reviews**, **CI triage**, **Replies** or **Blocked**, and a picker narrows it to one repository. The search box finds runs by repository or title.

Open a build run to see its detail page: its status and how long it took, the issue it came from, the pull request it produced (and whether that was merged or closed), the files it changed, the **policy gate** result (for a blocked run, each rule that fired and the file it fired on), its cost, the prompt version that drove it (such as `build@4`; older runs say "not recorded"), and an event log of each state change. The agent's own output stays in the runner; what reaches you is what it wrote in the pull request. A review, triage or reply gets a simpler page with its result, model, prompt version and cost.

### Repositories

Every repository the App is installed on, with a switch per row to **enable** or **disable** quellbot there. A disabled repository gets nothing: no plans, builds, reviews, triage, replies, labels or release notes. Select several rows to enable or disable them together.

**Configure** on a row opens its overrides. Blank fields inherit the account defaults:

| Field | What it overrides |
| --- | --- |
| Lane | Claude or Codex for this repository (only lanes you have connected) |
| Model | The model on that lane |
| Opening slugs | The slugs that start work on a new issue, one per line |
| Auto-build | Build right after planning, or wait for `/build` |
| Extra run env | `KEY=value` lines added to the runner's environment for builds, for example `NODE_ENV=test`. They can never override quellbot's own variables, such as the clone token or the model credential. |
| Codex effort | The reasoning effort, on the Codex lane |

The **Default model** card sets the account's lane and model, the same setting as on Connections. **At a glance** counts repositories, enabled ones, custom overrides, private ones and 30-day spend.

### Usage & budget

This month's model spend: billed spend against the cap for an API key, or usage marked as subscription and not billed for a Claude subscription. It shows an estimate of the Fly.io machine cost (Fly bills you directly), spend by repository, and the **monthly cap** field. The cap covers every kind of work and holds new work once it is reached. The per-run limit is shown but is a deployment safety limit, not a setting. See [Budgets and alerts](/use/budgets).

### Connections

- **Model credential**, with a Claude and a Codex tab: connect with the one-line command, or paste a Claude subscription token, an Anthropic API key or an OpenAI API key. Each is verified live before it is saved, and **Test connection** re-checks it. If OpenAI has rejected a ChatGPT connection, a banner says so here.
- **Model lane**: the default lane, its model and, for Codex, the reasoning effort. See [Models and effort](/connect/models).
- **GitHub App**: whether it is installed, and a link to manage which repositories it can see.
- **Fly.io runner**: connect a Fly access token, optionally with your own sandbox app name and image. Leave those blank to use the deployment's defaults. See [Fly.io](/deploy/fly) and [Docker](/deploy/docker) for the runners.

### Triggers

The account defaults for the automatic features. Each repository can override the slugs and auto-build under **Repositories, Configure**.

| Setting | Default | Page |
| --- | --- | --- |
| Slug triggers on new issues, and the slugs | On, `quell:` `build:` `fix:` | [Plan and build](/use/plan-and-build) |
| Auto-build after planning | On | [Plan and build](/use/plan-and-build#auto-build) |
| Triage labels on new issues | On | [Issue labels](/use/issue-labels) |
| Review every new pull request, and the size threshold | On, 7,000 added lines | [PR review](/use/pr-review) |
| Explain failed CI runs | On | [CI triage](/use/ci-triage) |

Turning pull request review off also turns off replies, `/review` and `/explain`. Changes apply from the next event. A repository that sets [`issues.labeling.enabled`](/configure/quellbot-yml#issues-labeling-enabled) in its `quellbot.yml` overrides the triage-label switch for itself; see [The file and the console](/configure/quellbot-yml#the-file-and-the-console).

### Alerts

Health events for your account, newest first, each with the repository and time:

| Alert | Raised when |
| --- | --- |
| **Token invalid** | A run was stopped because the connected Claude token was expired or revoked |
| **Budget cap** | A build was refused because the account reached its monthly cap |
| **Rate limited** | A run hit the provider's rate or usage limit |
| **Run failed** | A run was stopped by the per-run safety limit |

Dismiss them one by one or all at once; dismissing an alert dismisses it for everyone who manages the account. When the server can send email, **Token invalid** and **Budget cap** alerts on a personal account are also emailed to its owner's verified primary GitHub address, at most once a day each. An organisation has no single person to mail, so its alerts stay in the console. See [Budgets and alerts](/use/budgets).

## What the console never does

- Show a credential back to you. After saving, it only shows the kind and the last four characters.
- Let one account see another account's settings, runs or alerts, even to someone who manages both: the console shows one account at a time.
- Trigger work on its own. Runs start from GitHub, never from a button in the console.

::: check
1. Open `https://<your server>/app` and sign in with GitHub as a member of a served account. An account nobody has opened before lands on **Get started**.
2. Complete the four steps. Each collapses to a check mark, and the **Overview** banner disappears.
3. Comment `/build` on an issue. Within seconds it appears under **Runs** as active, and the **Overview** tile counts it in flight.
:::

::: trouble
**"Sign-in is unavailable. Sign-in is not set up on this deployment yet."** The server has no GitHub OAuth client configured. Set `GITHUB_OAUTH_CLIENT_ID` (or `GITHUB_APP_CLIENT_ID`) and `GITHUB_OAUTH_CLIENT_SECRET`; see the [environment reference](/configure/environment).

**"Sign-in failed. GitHub did not complete the sign-in."** The OAuth callback failed. Check that the OAuth app's callback URL is `https://<your server>/auth/github/callback`, matching `PUBLIC_URL` exactly, and that the client secret is current.

**"No access to this quellbot."** You signed in as a GitHub account that is not a member of any account the instance serves. Ask whoever runs it to add your organisation (or your login) to `ALLOWED_OWNERS` and to install the App there. For an organisation that is already listed, check that the App is installed on it and has the organisation permission **Members: read**; without it the server log says it could not check membership.

**No repositories are listed, or "The App isn't installed on @you yet."** Install the GitHub App on the account from the **Get started** page or **Connections, GitHub App**.

**An organisation you belong to is missing from the Account picker.** It is not in `ALLOWED_OWNERS`, the App is not installed on it, or the App lacks **Members: read**. Membership is remembered for five minutes, so sign out and in again after fixing it.

**"This deployment has no GitHub App configured."** The server is missing `GITHUB_APP_ID` or the App's private key.

**"Blocked. That request did not come from quellbot."** A form was submitted from another page or an old tab. Go back, reload, and try again.

**A connect code says "That code is expired or wrong."** Codes last 10 minutes and three uses. Get a fresh command from **Connections** and run it again.

**The Fly step says the token is valid but no payment method is linked.** Add a card under Fly.io, Billing, then verify again. Nothing is stored until the check passes.

**The console is reachable at two addresses.** Every address other than the one in `PUBLIC_URL` redirects to it for browsers, so bookmarks and sign-in cookies stay on one host. Webhooks, runner callbacks and the health check are not redirected.
:::
