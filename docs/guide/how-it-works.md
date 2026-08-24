# How it works

## The pipeline

```mermaid
sequenceDiagram
  autonumber
  participant GH as GitHub
  participant CP as Control plane
  participant R as Runner (your Fly account)
  participant AN as Anthropic

  GH->>CP: webhook (issue opened / labeled)
  CP->>CP: verify signature, dedupe delivery
  CP->>GH: check actor permission, load config
  CP->>CP: evaluate trigger → accepted
  CP->>R: run task (repo, issue, tokens)
  R->>GH: clone repo (installation token)
  R->>AN: run Claude Code agent
  AN-->>R: fix
  R->>GH: push bot branch
  CP->>GH: policy-gate the branch (compare API)
  alt gate passes
    CP->>GH: open pull request
  else gate blocks
    CP->>GH: delete branch, comment why
  end
  CP->>GH: update the single progress comment
```

## The run's states

Every run walks a strict state machine and always reaches a terminal state — so
there's never a stuck "in progress" comment.

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> preparing
  preparing --> running
  running --> policy_check
  policy_check --> publishing
  publishing --> pr_opened
  running --> no_fix
  running --> budget_exceeded
  running --> provider_error
  policy_check --> policy_blocked
  pr_opened --> [*]
  no_fix --> [*]
  policy_blocked --> [*]
  budget_exceeded --> [*]
  provider_error --> [*]
```

## Why it's safe

- The **sandbox holds no long-lived secret** you didn't put there; for API keys
  the credential stays in the gateway entirely.
- **Prompt injection has no exfiltration path**: the agent's only job is to
  produce a diff, which the deterministic [policy gate](/guide/security) then
  inspects on the control plane before anything is published.
- **Budgets are enforced where the tokens are counted**, not by asking the
  agent nicely.

## What is actually running the fix?

The **real `claude` CLI** (Claude Code) or the **real `codex` CLI** — the same
binaries you use interactively. quellbot pins the model and runs them headless
with repo-scoped context. Capability equals the tool you already use; what
changes is only *where* it runs and *what* it can see (your repo, not your
personal setup).
