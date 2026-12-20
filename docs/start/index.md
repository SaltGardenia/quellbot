# What is quellbot?

quellbot is an open-source AI teammate for GitHub: it reviews every pull request, explains failed CI and turns issues into pull requests, and it never merges. It lives in your repositories as a GitHub App, answers when you mention it, and drafts release notes.

You can [run it yourself](/start/quickstart), which is what these docs cover, or ask for access to the [hosted version](/help/faq#is-there-a-hosted-version). A small server receives GitHub's webhooks and keeps state in Postgres; the model work happens in a throwaway runner machine on Fly.io or Docker, using your own Claude or OpenAI credential. quellbot never pushes to your default branch and never edits your CI workflows. [How quellbot compares](/start/compare) sets it next to other tools.

This page explains the moving parts and the words the rest of the docs use, so the [quickstart](/start/quickstart) and the [deploy guides](/deploy/fly) read easily.

## The three things you connect

```mermaid
flowchart LR
  app["<b>A GitHub App</b><br/>that you create, installed<br/>on your repositories"] --> cp["<b>Your quellbot server</b><br/>webhooks, console,<br/>policy gate"]
  cred["<b>A model credential</b><br/>Claude or ChatGPT subscription,<br/>or an API key"] --> cp
  cp --> run["<b>A runner</b><br/>a throwaway Fly Machine<br/>or Docker container per run"]
  class cp accent
```

1. **The GitHub App.** Your team creates it and installs it on the repositories quellbot should work in. See [Create the GitHub App](/deploy/github-app).
2. **A model credential.** A Claude subscription token or an Anthropic API key, or a ChatGPT subscription or an OpenAI API key. It is your own account with the provider, and quellbot adds nothing on top. See [Models and effort](/connect/models).
3. **A runner.** Every plan, build and review runs in a machine that exists for that one run: a Fly Machine in your Fly account (recommended), or a container on the server's own Docker host. If no runner is connected, those features are off; nothing runs on the server instead. See [Architecture](/understand/architecture#runners).

## The words the docs use

| Word | Meaning |
| --- | --- |
| **Control plane** | Your quellbot server: it receives webhooks, keeps state in Postgres, serves the console, and is the only thing that writes to GitHub. |
| **Console** | The web pages your team signs in to with GitHub, to connect credentials and runners and change settings. |
| **Runner**, **sandbox** | The throwaway machine or container a run happens in. |
| **Lane** | Which agent CLI runs the work: Claude Code or OpenAI Codex. |
| **Slug** | The opening of a new issue's title or body line that starts work, such as `fix:`. |
| **Plan**, **build** | quellbot's two steps for an issue: a plan posted as a comment, then the change, opened as a pull request. |
| **Policy gate** | The deterministic check every change passes before any branch moves. See [Security model](/understand/security#the-policy-gate). |
| **Installation account** | A GitHub user or organisation the App is installed on, with its own settings. |
