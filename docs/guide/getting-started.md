# What is quellbot?

quellbot is a **GitHub App** and hosted service. When an issue gets a
trigger (a `quell:`, `build:` or `fix:` slug in its title or body, or a `/build`
comment), quellbot runs a real coding agent (Claude Code or Codex) against your
repository in an isolated machine in **your own cloud**, and opens a pull
request that fixes the issue. A human reviews and merges.

It **never** merges PRs, pushes to your default branch, or modifies CI
workflows. Those aren't settings you can flip — they're structural.

## The 3 things you connect

```mermaid
flowchart LR
  A[GitHub App<br/>installed on your repos] --> B[quellbot<br/>control plane]
  C[Model credential<br/>Claude or Codex] --> B
  B --> D[Runner<br/>ephemeral machine in YOUR Fly account]
```

1. **The GitHub App** — installed on the repositories quellbot should watch.
2. **A model credential** — Claude (subscription token or API key) or Codex
   (ChatGPT subscription or OpenAI API key). Your own account with the
   provider; you pay them directly and quellbot never marks it up.
3. **Your Fly.io account** — every run happens in a throwaway machine there,
   destroyed when the run ends. Nothing executes on quellbot's servers.

## Get started in minutes

1. Sign in at [console.quellbot.dev](https://console.quellbot.dev) with your
   GitHub account. Signing in creates your account.
2. The console's **Get started** page walks you through the three connections,
   one step at a time, and tells you what is left.
3. Open an issue whose title starts with `quell:`, or comment `/build` on any
   issue. quellbot posts a plan, then a pull request appears in about a minute.
   PR review and CI triage start working on their own.

Per-repo behavior is tuned in `.github/quellbot.yml` — see
[Per-repo config](/guide/repo-config).

::: info What you need
A GitHub account, a Claude or OpenAI credential, and a free
[Fly.io](https://fly.io) account (Fly asks for a card before it will create
machines; runs cost you their per-second machine pricing, typically about a
minute each).
:::

**Public repositories are free, unlimited, forever.** Private repositories,
personal and organization alike, are part of
[quellbot Pro](https://quellbot.dev/pricing).
