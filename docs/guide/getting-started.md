# What is quellbot?

quellbot is an **open-source, self-hosted GitHub App**. When an issue gets a
trigger (a `fix:` slug in its title or body, a `fix-me` label, or a `/fix`
comment), quellbot runs the **real Claude Code agent** against your repository
in an isolated sandbox, and opens a pull request that fixes the issue. A human
reviews and merges.

It **never** merges PRs, pushes to your default branch, or modifies CI
workflows. Those aren't settings you can flip — they're structural.

## The 3 pieces you set up

```mermaid
flowchart LR
  A[GitHub App<br/>you register] --> B[Control plane<br/>webhook + PR logic]
  C[Claude credential<br/>OAuth token or API key] --> B
  B --> D[Runner<br/>Fly Machine or your SSH host]
```

1. **A GitHub App** (yours) — installed on the repos you want fixed.
2. **A control plane** — one small always-on process that receives webhooks and
   opens PRs. Runs on a tiny box, a Fly app, or your laptop behind a tunnel
   while testing.
3. **A runner** — *where the agent actually runs*: an ephemeral **Fly** Machine,
   or a host you own over **SSH**.

## Try it with zero setup

The demo drives the entire pipeline with in-memory stores and a stand-in agent —
no GitHub App, no credential, no network:

```bash
pnpm install
pnpm demo
```

You'll see the trigger decision, the live progress-comment states, and the
pull-request body quellbot would open.

## Then go live

1. **Register your GitHub App** and **connect a Claude credential** — see
   [Configuration & secrets](/guide/configuration). This is where the
   environment variables and your OAuth token live.
2. **Pick a runner** — [Fly or SSH](/guide/runners).
3. **Install the App** on your repos and open a `fix:` issue.

::: info Requirements
Node 22+ and pnpm for the control plane. For the runner: a Fly account **or**
an SSH host with `git` and the `claude` CLI installed.
:::
