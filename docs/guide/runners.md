# Choosing a runner

The runner is *where the agent actually runs*. Both options run the identical
flow — clone → run the real Claude agent → push a bot branch → the control
plane policy-gates and opens the PR. Pick one with `RUNNER_BACKEND`.

```mermaid
flowchart TB
  subgraph Fly[fly-machines]
    direction TB
    F1[Create ephemeral Machine] --> F2[Clone + fix + push] --> F3[Machine auto-destroys]
  end
  subgraph SSH[ssh]
    direction TB
    S1[Connect to your host] --> S2[Clone + fix + push] --> S3[Host stays]
  end
```

## Comparison

| | **Fly** `fly-machines` | **SSH** `ssh` |
|---|---|---|
| Where the fix runs | throwaway Fly Machine, per issue (~1 min) then destroyed | a host you already own |
| Isolation | fresh microVM every run | your host, reused |
| You provide | a Fly API token | host + user + SSH key |
| Prereqs on the runner | none (baked into the image) | `git` + `claude` installed |
| Cost | Fly's per-second machine billing (cheap) | your host |
| Best when | you don't want to manage a box | you have one / want full control |

## Fly setup

```bash
# 1. Build + push the sandbox image and create the sandbox app
FLY_SANDBOX_APP=quellbot-sandbox ./scripts/fly-deploy.sh

# 2. In .env:
RUNNER_BACKEND=fly-machines
FLY_API_TOKEN=$(fly auth token)
FLY_SANDBOX_APP=quellbot-sandbox
SANDBOX_IMAGE_DIGEST=registry.fly.io/quellbot-sandbox:latest
```

The script builds `sandbox/Dockerfile` (Node 22 + git + ripgrep + the Claude
Code CLI) and pushes it to your Fly registry. Each run creates a Machine from
that image with `auto_destroy` on.

::: warning Fly requires billing
Fly needs a card or prepaid credit on the account before it will create any
app or machine, even on the free tier. Sandbox machines are cheap (a minute
each) but the account must have billing enabled.
:::

## SSH setup

Point quellbot at a host you control. It runs the same sandbox entrypoint over
SSH (piped to stdin — nothing is written to your host permanently except the
per-run clone in a temp dir).

```bash
# On the host, once:
npm install -g @anthropic-ai/claude-code
# (git is usually already present)

# In .env on the control plane:
RUNNER_BACKEND=ssh
SSH_HOST=your.host
SSH_USER=quellbot
SSH_KEY_PATH=/path/to/deploy_key
# SSH_PORT=22
```

::: tip Isolation note
The SSH host is reused across runs, so it's less isolated than a fresh Fly
microVM. Use a dedicated box (or a container on it) if the repos you fix accept
untrusted contributions.
:::

## Dev-only: `local-claude`

`RUNNER_BACKEND=local-claude` runs the agent on the control-plane host itself
using its local `claude` login. Handy for hacking on quellbot; not for real
deployments.
