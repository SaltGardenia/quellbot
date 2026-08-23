---
layout: home

hero:
  name: quellbot
  text: Turn issues into pull requests.
  tagline: "A GitHub App that plans and builds. Put a quell: slug on an issue and quellbot posts a plan, then opens a reviewable PR. You review and merge. It never merges for you, never touches your default branch, never edits CI."
  actions:
    - theme: brand
      text: Get started
      link: /guide/getting-started
    - theme: alt
      text: Configuration & secrets
      link: /guide/configuration
    - theme: alt
      text: View on GitHub
      link: https://github.com/abdulmunimjemal/quellbot

features:
  - icon: 🏷️
    title: Trigger from an issue
    details: "A fix: slug in a new issue's title or body, a fix-me label, or a /fix comment. No workflow files, no repo changes."
  - icon: 🔒
    title: Credential-free by design
    details: "The agent runs in an isolated sandbox and reaches the model only through a budget-capped gateway. Prompt injection has no exfiltration path."
  - icon: 🧱
    title: A real policy gate
    details: "Deterministic checks before any push. Workflow edits, secrets, oversized diffs, and symlinks are blocked. quellbot cannot modify your CI."
  - icon: 🤖
    title: The real Claude Code agent
    details: "Not a reimplementation. quellbot shells out to the actual claude CLI, so capability equals Claude Code, scoped to your repo."
  - icon: ☁️
    title: Two ways to run it
    details: "Ephemeral Fly Machines (nothing to manage), or a host you already own over SSH. Same flow, your choice."
  - icon: 💳
    title: Bring your own Claude
    details: "A subscription OAuth token (flat-rate, predictable) or an API key (metered with hard budgets). Your credential never leaves your control plane."
---

## In one minute

```bash
git clone https://github.com/abdulmunimjemal/quellbot && cd quellbot
pnpm install
pnpm demo        # watch the whole pipeline with no credentials
```

Then wire your GitHub App + Claude credential and pick a runner — see
[Get started](/guide/getting-started).

::: tip Your credential, your cloud
Every model run happens in an ephemeral machine in **your own** Fly account,
with **your own** model credential, and is destroyed when the run ends. Our
control plane runs no agent compute at all.
:::
