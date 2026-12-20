# FAQ

Short answers to the questions people ask most about quellbot, each with a link to the page that has the whole story.

## The basics

### What is quellbot?

An open-source AI teammate for GitHub. It reviews every pull request, explains failed CI and turns issues into pull requests, and it never merges. It also answers when you mention it, labels new issues and drafts release notes. See [What is quellbot?](/start/).

### Is it free?

Yes. quellbot is open-source software under the [GNU AGPL v3.0](https://github.com/abdulmunimjemal/quellbot/blob/main/LICENSE). There is no paid tier and no payment code. You pay only for what you run it on and for your model provider. The name and logo are covered by the [trademark policy](https://github.com/abdulmunimjemal/quellbot/blob/main/TRADEMARKS.md).

### Is there a hosted version?

Yes, but it is not open to everyone yet. The maintainers run an instance at [console.quellbot.dev](https://console.quellbot.dev) from the same code. Only GitHub accounts we have added can use it. Using it costs nothing from us, but you bring two accounts of your own, each billed to you by its provider: a Claude or OpenAI account for the model, and a [Fly.io](https://fly.io) account where the runs happen. Open sign-up needs limits the server does not have today: an account with no model credential or runner of its own could fall back to the server's. To ask for access, post in [GitHub Discussions](https://github.com/abdulmunimjemal/quellbot/discussions) with the name of your GitHub account or organisation. Never post a key or a token there. If you want to start now, [self-host it](/start/quickstart).

### Can my company use it?

Yes, under the AGPL's terms. The one that usually matters: if you modify quellbot and let people use your modified version over a network, you must offer them its source. Running it unmodified for your own team is the ordinary case.

### How do I add or remove a teammate?

In your GitHub organisation. Its members can sign in to the console, and someone you remove loses access within about five minutes. See [Manage your team](/deploy/team).

### How is it different from CodeRabbit, Kodus or Copilot?

It is fully open source, you run it yourself, and it can use a Claude or ChatGPT subscription you already have. The others support more platforms or need less setup. [How quellbot compares](/start/compare) has the details and the sources.

### Does it work with GitLab or Bitbucket?

No. quellbot is a GitHub App and speaks only to GitHub, including GitHub Enterprise Cloud organisations. CI triage reads GitHub Actions runs.

## Cost

### What does it cost to run?

Four things, all billed to you directly by the people who provide them:

| Item | What it is |
| --- | --- |
| The control plane | One small always-on machine. The Fly config in the repository uses one shared CPU and 512 MB. |
| Postgres | Any Postgres 16 or newer: a managed one, or the one in the Compose file. |
| Runner time | One short-lived machine or container per run, billed per second while it exists. On Fly, each sandbox has one shared CPU and 1 GB. |
| The model | Your Claude or ChatGPT subscription, or per-token billing on an Anthropic or OpenAI API key. |

On Fly.io the first three start at about $8 a month with the smallest database, from Fly's prices on 20 December 2026. [The cost table](/deploy/fly#costs) has the details. quellbot adds nothing on top. The console's **Usage & budget** page shows what each run cost on metered credentials. See [Budgets and alerts](/use/budgets).

### What machine do I need to run it with Docker?

Each run is limited to 1 CPU and 1 GB of memory, and needs that on top of the server and Postgres. Allow about 3 GB of disk for the images, plus the database. We have not measured a minimum for the whole machine yet, so start with more than that and watch it. `DOCKER_RUNNER_CPUS` and `DOCKER_RUNNER_MEMORY_MB` change the limit per run.

### Does it run on an Apple Silicon Mac?

Yes, with one extra step up to v0.11.0: the published sandbox image is for Intel and AMD machines, so you build it yourself. The [quickstart](/start/quickstart#_3-fetch-the-sandbox-image-3-minutes-in-the-background) has the two commands.

### How do I stop it spending too much?

Set a monthly cap under **Usage & budget**. Once metered spend reaches it, every model call holds until the month turns: plans, builds, reviews, CI triage, replies, labels and release notes. The cap is a soft stop, so also set a spend limit with your model provider. A subscription credential is a flat price and is not held by the cap. See [Budgets and alerts](/use/budgets).

### Why does a pull request say "Cost: $0.00"?

The build ran on a lane that reports no dollar cost (Codex reports tokens only), or it was cut off by its time limit before the CLI could report one, or it ran on a sandbox image older than the server. A Claude build on a current image records the cost the CLI reported. See [Known limitations](/understand/limitations#spend-and-limits).

## Models and credentials

### Which models does it support?

Two lanes: the **Claude Code CLI** (Claude models, with a Claude subscription token or an Anthropic API key) and the **OpenAI Codex CLI** (with a ChatGPT subscription or an OpenAI API key). You pick the lane and model per account, and can override them per repository. See [Models and effort](/connect/models).

### Can I use my Claude or ChatGPT subscription instead of an API key?

Yes, and for a small team it is usually the cheaper, more predictable option. Connect it with the [connect CLI](/connect/cli): a [Claude subscription](/connect/claude-subscription) uses a token from `claude setup-token`, and a [ChatGPT subscription](/connect/chatgpt-subscription) uses a sign-in quellbot keeps refreshed. Check that your provider's terms allow the use you have in mind.

### Where is my credential stored?

In your Postgres database, encrypted with AES-256-GCM under your `SECRET_KEY`. It is decrypted only to start a run on your runner, where the CLI needs it to call the model. It never appears in a URL, a task payload or a log line. See [Security model](/understand/security#credentials).

## Your code

### What can quellbot see in my repositories?

What the GitHub App is installed on and allowed to read: code, issues, pull requests, checks and Actions logs. Each run's sandbox gets a clone token for **one** repository, read-only, expiring within the hour.

### Does my code leave my infrastructure?

The parts of it a run needs are sent to your model provider, exactly as when you use Claude Code or Codex yourself: the diff for a review, the logs for CI triage, the files the agent reads while it plans or builds. The runner itself is on your infrastructure. quellbot sends nothing to its authors. A runner can reach only its model provider, your server, GitHub while it clones and, for a build, the package registries you allow; see [Runner egress](/understand/security#runner-egress).

### Will it ever merge a pull request?

No. There is no merge call anywhere in its GitHub client. It opens pull requests and reviews them; a person merges.

### Can it change my CI workflows?

No. `.github/workflows/**`, `.github/actions/**` and the other protected paths are refused before anything is written to GitHub, whatever the agent does and whatever your configuration says. See [Security model](/understand/security#the-policy-gate).

### Can it push to `main`?

No. A runner holds no token that can write, and the control plane only ever moves a branch under `quellbot/`, never the default branch.

### Is it safe on a public repository?

Strangers cannot start a plan or a build, and cannot ask for a review or an answer: those take write access. They can open pull requests that get reviewed automatically, which spends your budget, and they can write issue and pull request text that tries to steer the model. quellbot fences that text as data, gates every change, and lets a runner reach only its model provider, its callbacks and the registries you allow, but an injected agent could still send code to an attacker's account on one of those, so on a public repository prefer a credential with a provider spend limit. See [Known limitations](/understand/limitations).

## How it behaves

### How is it different from running an agent on my laptop?

It is the same CLI, run headless, with three differences: it runs on a fresh machine for every task, with nothing of yours on it except the one repository; it posts its plan before writing code, so the team can steer it; and everything it produces is checked by code it cannot influence before it reaches a branch.

### Why did nothing happen when I opened an issue?

The usual reasons: the title does not start with a slug such as `fix:`, the author does not have write access, slug triggers are off under **Triggers**, or the repository is disabled. A maintainer can always reply `/build`. See [Troubleshooting](/help/troubleshooting#nothing-happens-on-an-issue).

### Can I use it for reviews only?

Yes. Turn off **Slug triggers on new issues** under **Triggers**, and nothing starts a build except a `/build` comment. Reviews, replies and CI triage keep working.

### Does it need a `quellbot.yml`?

No. Without one, every repository uses the defaults. Add one to limit the paths a build may touch, tune reviews, or set the run time limit. See [Examples](/configure/examples).

### Does it learn from my code?

quellbot keeps no model of its own and trains nothing. What your model provider does with the requests it receives is governed by your agreement with that provider.

## Running it

### Do I need Fly.io?

No, but it is the recommended runner: each run gets its own VM that is destroyed afterwards. The Docker runner starts a container on the server's own host instead, which is simpler for a trial and weaker as isolation. See [Docker](/deploy/docker).

### Can several teams share one instance?

One instance is meant for one team. It can serve several GitHub accounts, for example your organisation and a few personal accounts, listed in `ALLOWED_OWNERS`, and each keeps its own settings, credentials and runs. People sign in only to the accounts they belong to. See [Manage your team](/deploy/team).

### Can I run more than one control-plane machine?

No. Some state lives in the process's memory, so a deployment runs exactly one. See [Architecture](/understand/architecture#one-process-on-purpose).

### How do I stop quellbot on one repository?

Disable it under **Repositories** in the console. That stops every feature there. To stop it everywhere, uninstall the GitHub App.

### How do I remove an account and its data?

On the hosted version, write to support@quellbot.dev. On your own server, there is no delete button in the console. Uninstall the GitHub App from the account's GitHub settings: GitHub revokes its access and stops sending events, so quellbot stops acting there. Disconnecting a credential under **Connections** deletes it. Removing an account's remaining rows from the database is a task for whoever runs the instance.

### Where do I report a problem?

The console has a **Report an issue** link on every page. It opens the quellbot repository's issues, or your fork's when the server sets `QUELLBOT_REPO_URL`. See [Support](/help/support).
