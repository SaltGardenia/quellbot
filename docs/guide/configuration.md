# Configuration & secrets

This is the page you asked for: **where everything gets set.**

## Where configuration lives

quellbot has exactly two configuration surfaces:

| Surface | Who sets it | Where | Controls |
|---|---|---|---|
| **Deployment env** | you, the operator | **on the host running the quellbot control plane** — real env vars or a local `.env` the process reads at boot | credentials, the GitHub App, the runner, default caps |
| **Per-repo file** | each repo's maintainers | `.github/quellbot.yml` inside each repo you install the App on | triggers, model tier, budgets, path rules |

::: warning This is NOT in a GitHub repo
Deployment env belongs to **the machine where you run the quellbot server**
(your VPS, a Fly app, your laptop while testing). It is **not** committed to
any repository — not quellbot's, and definitely not the repos being fixed. The
only thing that lives *inside* your repos is the optional
`.github/quellbot.yml` (which holds no secrets).
:::

Everything secret — your Claude token, the App private key, the webhook
secret — is **deployment env**. It is read once at boot and never written
anywhere else. See [per-repo config](/guide/repo-config) for the other surface.

## Setting the deployment env

On a real server, prefer actual environment variables via your platform's
secret store (below). For local development, the control plane also reads a
`.env` file from the directory you launch it in. Either way, these values live
on **your control-plane host**, not in a repo.

To use a local `.env` for development, copy the template and fill it in:

```bash
cp .env.example .env
$EDITOR .env
```

::: danger Never commit secrets
`.env` and `*.pem` are git-ignored. Do not commit them. On a real host, prefer
your platform's secret store (below) over a file on disk.
:::

### On a server / platform instead of a file

The loader only sets a variable if it isn't already in the environment, so
**real environment variables win over the file**. Use whatever your platform
provides:

::: code-group
```bash [Fly secrets]
fly secrets set MODEL_CREDENTIAL=sk-ant-oat01-... GITHUB_WEBHOOK_SECRET=...
```
```ini [systemd]
# /etc/quellbot.env  (EnvironmentFile=)
MODEL_CREDENTIAL=sk-ant-oat01-...
GITHUB_WEBHOOK_SECRET=...
```
```bash [Docker]
docker run --env-file .env quellbot ...
```
:::

## Your Claude credential (the important one)

quellbot brings **your** Claude, one of two kinds:

::: code-group
```bash [Subscription OAuth token — recommended]
# Generate a long-lived token tied to your Claude subscription:
claude setup-token
# copy the sk-ant-oat01-... value, then in .env:
#   MODEL_CREDENTIAL=sk-ant-oat01-...
#   MODEL_CREDENTIAL_KIND=claude_oauth_token
```
```bash [Anthropic API key]
# From console.anthropic.com. In .env:
#   MODEL_CREDENTIAL=sk-ant-api03-...
#   MODEL_CREDENTIAL_KIND=anthropic_api_key
```
:::

::: tip Which should I use?
**OAuth token** is flat-rate (covered by your subscription) — predictable cost,
no per-token billing, so quellbot applies only a runaway guard. **API key** is
billed per token, so quellbot enforces a hard cents budget per run. See
[Triggers & budgets](/guide/triggers).
:::

## Full environment reference

### Required

| Variable | What it is | How to get it |
|---|---|---|
| `GITHUB_APP_ID` | Your GitHub App's numeric ID | shown on the App's settings page |
| `GITHUB_APP_PRIVATE_KEY_PATH` | Path to the App's `.pem` private key | "Generate a private key" on the App page |
| `GITHUB_WEBHOOK_SECRET` | Secret GitHub signs webhooks with | you choose it when registering the App |
| `MODEL_CREDENTIAL` | Your Claude OAuth token or API key | `claude setup-token`, or console.anthropic.com |
| `MODEL_CREDENTIAL_KIND` | `claude_oauth_token` or `anthropic_api_key` | matches the above |

### Runner selection

| Variable | Default | Notes |
|---|---|---|
| `RUNNER_BACKEND` | `local-claude` | `fly-machines`, `ssh`, or `local-claude` (dev only) |
| `FLY_API_TOKEN` | — | Fly runner: `fly auth token` |
| `FLY_SANDBOX_APP` | — | Fly runner: the app hosting sandbox machines |
| `SANDBOX_IMAGE_DIGEST` | — | Fly runner: image ref from `scripts/fly-deploy.sh` |
| `SSH_HOST` / `SSH_USER` / `SSH_KEY_PATH` | — | SSH runner: your host, user, private key |
| `SSH_PORT` | `22` | SSH runner: optional |

### Behavior & caps

| Variable | Default | Notes |
|---|---|---|
| `DEFAULT_MODEL_TIER` | `sonnet` | `sonnet` or `opus`; per-repo config can override |
| `DEFAULT_PER_RUN_CAP_CENTS` | `100` | Hard budget per run — **API keys only** |
| `DEFAULT_MONTHLY_CAP_CENTS` | `2000` | Monthly spend cap per installation |
| `DEFAULT_MAX_CONCURRENCY` | `1` | Max concurrent runs per installation |
| `MAX_MODEL_CALLS_PER_RUN` | `100` | Runaway guard — **subscription tokens** |
| `OPS_TOKEN` | — | Enables the ops page; unset = page disabled |
| `PORT` | `8788` | Webhook + gateway listen port |

## A minimal working `.env`

```bash
# GitHub App (from `npx quellbot init`, or register by hand)
GITHUB_APP_ID=123456
GITHUB_APP_PRIVATE_KEY_PATH=./quellbot.private-key.pem
GITHUB_WEBHOOK_SECRET=<random hex you set on the App>

# Your Claude subscription token
MODEL_CREDENTIAL=sk-ant-oat01-...
MODEL_CREDENTIAL_KIND=claude_oauth_token

# Run the agent on Fly
RUNNER_BACKEND=fly-machines
FLY_API_TOKEN=fm2_...
FLY_SANDBOX_APP=quellbot-sandbox
SANDBOX_IMAGE_DIGEST=registry.fly.io/quellbot-sandbox:latest

DEFAULT_MODEL_TIER=opus
```

Then start the control plane:

```bash
pnpm dev
```
