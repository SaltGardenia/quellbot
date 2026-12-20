# Support

quellbot is free, open-source software maintained by volunteers. Help happens in the open on GitHub, where an answer can help the next person too. This page says where to take each kind of question, what to include so a problem can be reproduced, and how to report a security issue privately.

## Where to go

```mermaid
flowchart TB
  q{"What do you have?"}
  q -- "A question, setup help,<br/>an idea" --> d["GitHub Discussions"]
  q -- "Something is broken" --> docs["Troubleshooting first"]
  docs -- "Not covered" --> bug["A bug report issue"]
  q -- "A feature you need" --> feat["A feature request issue"]
  q -- "A security problem" --> sec["Private vulnerability report<br/>never a public issue"]
  class sec accent
```

| You have | Go to |
| --- | --- |
| A question, a setup problem, an "is this expected?" | [GitHub Discussions](https://github.com/abdulmunimjemal/quellbot/discussions). Search first; someone may have asked already. |
| Something that does not work | [Troubleshooting](/help/troubleshooting), then a [bug report](https://github.com/abdulmunimjemal/quellbot/issues/new/choose) if it is not covered. |
| A feature you need | A [feature request](https://github.com/abdulmunimjemal/quellbot/issues/new/choose), or a Discussion if the idea needs shaping. Check [Known limitations](/understand/limitations) and the open issues first. |
| A vulnerability | GitHub's private [Report a vulnerability](https://github.com/abdulmunimjemal/quellbot/security/advisories/new) form. Never an issue, a Discussion or a pull request. |

The console has a **Report an issue** link at the foot of its sidebar, on every page. It opens the quellbot repository's issues. If your team runs a fork and tracks its own issues, set `QUELLBOT_REPO_URL` on the server (for example `https://github.com/acme/quellbot`) and the link follows it.

## A bug report that gets fixed

A bug we can reproduce is a bug we can fix. The bug report form asks for each of these:

- **The version.** The release tag or commit you deployed. `/healthz` reports it:

  ```sh
  curl -s https://<your-server>/healthz
  # {"ok":true,"service":"quellbot","version":"v0.11.0","db":true,"appConfigured":true,"credential":false}
  ```

- **Your runner:** Fly or Docker, and whether the sandbox image is from the same release.
- **The output of `quellbot doctor`** ([Check a deployment](/deploy/doctor)), which never prints a secret.
- **Your lane:** Claude or Codex, and the model if you changed it.
- **What you did, what you expected, what happened**, step by step.
- **The log lines** around the problem, from the server and, if the run got that far, the runner. [Troubleshooting](/help/troubleshooting#start-here-read-the-log) shows how to get them.
- **Your `.github/quellbot.yml`**, if a repository is involved.

::: warning Remove secrets before you paste
quellbot redacts secret-shaped strings from its own logs, but check anyway. Remove API keys (`sk-ant-...`, `sk-...`), GitHub tokens (`ghp_...`, `ghs_...`, `github_pat_...`), subscription tokens, your webhook secret, your `SECRET_KEY`, your database URL and the private key.
:::

One problem per issue, please.

## Security problems

Report them privately through [Report a vulnerability](https://github.com/abdulmunimjemal/quellbot/security/advisories/new) on the repository's Security tab. Only the maintainers see the report, and the fix and the advisory are worked on there together. A useful report says what an attacker can do and what they need first, how to reproduce it, and the version and runner you tested. The full policy, including which versions get fixes, is in [SECURITY.md](https://github.com/abdulmunimjemal/quellbot/blob/main/SECURITY.md).

## What to expect

- There is **no paid support**, no support contract and no service-level agreement. Answers come from the maintainers and the community when they have time.
- There is no chat channel, and no support by email for servers you run yourself. Everything goes through GitHub. The one exception is an account on the hosted version at console.quellbot.dev: for a question about its data, or to have it deleted, write to support@quellbot.dev.
- Only the **latest release** gets fixes, security fixes included. Upgrade to it before reporting, if you can: the problem may already be gone. See [Upgrading](/deploy/upgrading).
- If you need guaranteed response times for your deployment, plan to debug it yourself. The [code tour](/contribute/code-tour) and [Architecture](/understand/architecture) are the places to start reading.

## Conduct

Everyone taking part is expected to follow the [Code of Conduct](https://github.com/abdulmunimjemal/quellbot/blob/main/CODE_OF_CONDUCT.md). A conduct concern goes through the same private report form, with a title starting "Conduct:". If your concern is about the maintainer, use GitHub's own [Report abuse](https://docs.github.com/en/communities/maintaining-your-safety-on-github/reporting-abuse-or-spam) instead.

::: check
Before you open an issue:

1. You searched [Troubleshooting](/help/troubleshooting), the [FAQ](/help/faq) and the existing issues.
2. You are on the latest release, or say why you cannot be.
3. Your report has the version, runner, lane, steps and redacted log lines.
:::
