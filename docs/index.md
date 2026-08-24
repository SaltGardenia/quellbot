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
      text: Open the console
      link: https://console.quellbot.dev
    - theme: alt
      text: Settings & configuration
      link: /guide/configuration

features:
  - icon: 🏷️
    title: Trigger from an issue
    details: "A quell: slug in a new issue's title or body, or a /build comment. No workflow files, no repo changes."
  - icon: 🔒
    title: No exfiltration path
    details: "The agent runs in a throwaway machine with deny-by-default egress. A prompt-injected agent has nowhere to send anything."
  - icon: 🧱
    title: A real policy gate
    details: "Deterministic checks before any push. Workflow edits, secrets, oversized diffs, and symlinks are blocked. quellbot cannot modify your CI."
  - icon: 🤖
    title: The real agents
    details: "Not a reimplementation. quellbot shells out to the actual Claude Code and Codex CLIs, so capability equals the tool you already use, scoped to your repo."
  - icon: ☁️
    title: Your cloud, not ours
    details: "Every run happens in an ephemeral machine in your own Fly.io account, destroyed when the run ends. Our control plane runs no agent compute."
  - icon: 💳
    title: Bring your own credential
    details: "Claude or Codex, subscription or API key. You pay your provider directly and quellbot never marks it up. Public repos are free forever."
---

## In one minute

1. Sign in at [console.quellbot.dev](https://console.quellbot.dev) with GitHub.
2. The **Get started** page walks you through the three connections: the GitHub
   App, a model credential, and your Fly.io account.
3. Open an issue whose title starts with `quell:`, or comment `/build` on any
   issue. quellbot posts a plan, then a pull request.

::: tip Your credential, your cloud
Every model run happens in an ephemeral machine in **your own** Fly account,
with **your own** model credential, and is destroyed when the run ends. Our
control plane runs no agent compute at all.
:::
