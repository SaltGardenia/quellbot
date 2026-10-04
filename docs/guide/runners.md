# Where runs happen

Every run (fix, build, review, CI triage, reply) executes in an **ephemeral
machine in a Fly.io account**: your own, or the one the deployment provides for
its team. quellbot's control plane orchestrates
(webhooks, GitHub I/O, the dashboard, your data) and runs **no agent compute**.
If the deployment sets its own runner (`FLY_API_TOKEN`, `FLY_SANDBOX_APP` and
`SANDBOX_IMAGE_DIGEST`), every account on it uses that runner unless it
connects its own; a repository's or account's own connection always wins. With
no runner from any of those, compute features are simply off; nothing silently
runs on quellbot's servers instead.

```mermaid
flowchart TB
  F1[Create ephemeral Machine<br/>in YOUR Fly account] --> F2[Clone + agent +<br/>hand the change back] --> F3[Machine auto-destroys]
```

## Why it works this way

- **Your credential stays on your infrastructure.** The model credential is
  decrypted only to hand to a machine you own, protected there by
  deny-by-default egress, and the machine is destroyed when the run ends.
- **Fresh microVM every run.** No state is shared between runs or between
  repositories.
- **You pay Fly directly** at their per-second machine pricing, typically
  about a minute per run. quellbot never marks up compute.

## Connecting your Fly account

Two ways, both under **Console → Connections** (or the Get started page):

::: code-group
```text [In the browser]
1. Create a free account at fly.io (Fly asks for a card before it
   will create machines, even on the free allowance).
2. Open Fly.io -> Account -> Access Tokens and create a token named
   "quellbot".
3. Paste it under Connections -> Fly.io. The sandbox app and image
   default automatically.
```
```bash [With the Fly CLI]
# Signed in to flyctl on your machine? One command connects it:
# Paste the command the console shows; it names your server with --host.
npx quellbot-connect fly <code-from-the-console> --host https://<your-server>
```
:::

::: warning Fly requires billing
Fly needs a card or prepaid credit on the account before it will create any
machine, even on the free tier. Sandbox machines are cheap (about a minute
each) but the account must have billing enabled.
:::
