# Architecture

quellbot has three parts. A control plane receives GitHub's webhooks, keeps state in Postgres and serves the console. Runner machines, started on Fly.io or Docker for one run each, do the model work with your credential. GitHub is where everything shows up: plans, pull requests, reviews and comments.

```mermaid
flowchart TB
  gh["<b>GitHub</b><br/>issues, pull requests, checks"]
  cp["<b>Control plane</b><br/>webhooks, console, policy gate"]
  db[("<b>Postgres</b>")]
  rn["<b>Runner machine</b><br/>one per run, then destroyed"]
  ai["<b>Model provider</b><br/>Anthropic or OpenAI"]

  gh -- webhooks --> cp
  cp -- state --> db
  cp -- starts a run --> rn
  rn -- your credential --> ai
  cp -- plans, reviews, pull requests --> gh

  class cp accent
```

This page explains each part, why the control plane never runs model work itself, and how the pieces talk to each other.

## Runners

A runner is where agent work happens. For every run the control plane starts a fresh sandbox from the sandbox image (`sandbox/Dockerfile`), and the sandbox is removed when the run ends. `RUNNER_BACKEND` picks where sandboxes start; every backend speaks the same protocol, so the only thing that differs between them is how a sandbox is started, watched and removed.

The protocol has two kinds of run:

- **A prompt run** (plan, review, reply, CI triage, release notes, issue labels) registers its prompt with the control plane under a random id and a short-lived token, then starts a sandbox whose environment holds the model credential and two URLs. The sandbox fetches its prompt from `TASK_URL`, runs the model CLI, and posts the answer to `RESULT_URL`. Both URLs carry the token, which is checked in constant time and stops working when the run settles or times out. The prompt never carries a credential, and a planning run also gets a clone token so the agent can read the code.
- **A fix run** (build) registers its task the same way: the build prompt, which the control plane renders from `prompts/build.md` with the issue and the plan fenced as data, for whichever lane the repository uses. The sandbox starts with the model credential, a clone token, `TASK_URL` and `RESULT_URL` in its environment. It fetches the build prompt, clones the repository, runs the agent, and posts the files it changed to `RESULT_URL`. It pushes nothing. The control plane writes those files as a commit that no branch points at, reads that commit's diff back from GitHub, and runs the policy gate on it. Only if the gate passes does the control plane point the run's `quellbot/issue-N` branch at the commit and open the pull request. A blocked change never reaches a branch.

The clone token a runner gets is minted for the one repository the run is about, with read access to its contents and nothing else, and it expires within the hour. A runner cannot push, open a pull request, or touch another repository in the installation; every write to GitHub is made by the control plane with its own token, after the gate. Because the server and the sandbox image share this protocol, run an image built from the same quellbot release as the server: an older image expects the issue in its environment or tries to push, and its builds fail.

A sandbox reaches the control plane at `RUNNER_CALLBACK_URL`, or at the public URL when that is unset. A Fly Machine calls back over the internet, so it needs `https`; a Docker container may also use plain `http` to an address on the same host, such as the server's compose service name.

Either kind of run on a ChatGPT sign-in may rotate its refresh token inside the sandbox, so the sandbox also gets a one-use `CODEX_WRITEBACK_URL` to return the rotated sign-in to; without it the stored token would be spent and the next run would fail.

```mermaid
sequenceDiagram
  participant CP as Control plane
  participant B as Backend
  participant S as Sandbox
  CP->>CP: register the task (id + token)
  CP->>B: start a sandbox (image, env, limits)
  B->>S: create and start
  S->>CP: GET TASK_URL
  CP-->>S: the prompt (and, for a build, the issue and plan inside it)
  S->>S: run the model CLI with your credential
  S->>CP: POST RESULT_URL
  CP->>B: remove the sandbox
```

While a prompt run waits, the control plane checks on its sandbox. A sandbox that exits or disappears without answering ends the run at once instead of holding it until the timeout.

| Backend | `RUNNER_BACKEND` | How a sandbox starts |
| --- | --- | --- |
| Fly.io (recommended) | `fly-machines` (default) | An `auto_destroy` Fly Machine, created through the Machines API in the Fly app you connect. See [Deploy on Fly.io](/deploy/fly). |
| Docker | `docker` | A throwaway container on the server's own Docker host, created through the Docker Engine API with resource limits, no host mounts and no privileges. Weaker isolation than a Fly Machine; see [the Docker runner](/deploy/docker#the-docker-runner). |

The code lives in `src/adapters/runner/`: `sandbox-runner.ts` is the protocol, `fix-backend.ts` reads a fix back, `task-registry.ts` holds the in-flight prompt tasks, and one file per backend does the starting (`fly-machines.ts`, and `docker.ts` with its Engine API client in `docker-engine.ts`). `select.ts` picks the backend and its settings.
