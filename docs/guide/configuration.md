# Settings & configuration

quellbot has exactly two configuration surfaces:

| Surface | Who sets it | Where | Controls |
|---|---|---|---|
| **The console** | the account owner | [console.quellbot.dev](https://console.quellbot.dev) | connections (model, Fly), default lane and model, triggers, budgets, alerts, your plan |
| **Per-repo file** | each repo's maintainers | `.github/quellbot.yml` inside each repo the App is installed on | triggers, model tier, budgets, path rules, review behavior |

Nothing secret ever lives in a repository. Credentials are connected in the
console, encrypted at rest, and decrypted only to start a run in your own
cloud. The only thing inside your repos is the optional `.github/quellbot.yml`
(which holds no secrets) — see [per-repo config](/guide/repo-config).

## Connections

All three connections live under **Console → Connections** (the Get started
page walks new accounts through them in order).

### Claude

::: code-group
```bash [Subscription token — recommended]
# On a machine where you use Claude, mint a long-lived token
# tied to your subscription, then connect it with one command:
npx quellbot-connect claude <code-from-the-console>
```
```text [Anthropic API key]
From console.anthropic.com. Paste it under Connections -> Claude.
An API key is a plain secret with no session to expire, so pasting is fine.
```
:::

::: tip Which should I use?
A **subscription token** is flat-rate, covered by your Claude plan:
predictable cost, no per-token billing, so quellbot applies only a runaway
guard. An **API key** is billed per token, so quellbot enforces a hard cents
budget per run. See [Triggers & budgets](/guide/triggers).
:::

### Codex

A **ChatGPT subscription** connects through the same CLI
(`npx quellbot-connect codex <code>`): it mints an independent credential via
the device-code flow, so your local Codex login is never touched. An **OpenAI
API key** can simply be pasted. The default lane, the model on that lane, and
the reasoning effort are set under **Connections → Model lane**, or under
**Repositories → Default model**: they are the same settings, so either page
does it.

### Fly.io

Runs happen in your own Fly account. Connect it either way:

- **Browser**: create a token at Fly.io → Account → Access Tokens and paste it
  under Connections (the sandbox app and image default automatically).
- **CLI**: signed in to `flyctl`? `npx quellbot-connect fly <code>` reads a
  token and connects it.

## Budgets

Under **Console → Usage & budget**:

- **Per-run cap** — a hard ceiling in cents for a single run (API keys).
- **Monthly cap** — a soft stop: once metered spend crosses it, new work of
  every kind holds until the month rolls over.
- Subscription credentials are flat-rate, so runs carry a **runaway guard** on
  model calls instead of a dollar cap.

## Per-repo file

Everything a repository can override lives in
[`.github/quellbot.yml`](/guide/repo-config), validated on every run; an
invalid file fails safe with a comment, never a silent ignore.
