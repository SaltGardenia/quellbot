# 0006. Runners are Fly.io (recommended) or Docker; SSH is gone

**Status:** Accepted

## Context

A runner backend has to start an isolated sandbox from an image, pass it an environment, tell when it has exited, and remove it. Three backends existed at one point: Fly Machines, a Docker host, and an SSH host. The SSH runner put tokens on a remote command line, where any user on that host could read them with `ps`, and it could not offer a fresh machine per run. Self-hosters need one path that is safe for real use and one that is easy to try on a single machine.

## Decision

Two backends, behind one `SandboxBackend` port and one runner protocol (`src/adapters/runner/sandbox-runner.ts`):

- **Fly.io Machines** (`RUNNER_BACKEND=fly-machines`, the default and the recommendation): each run is its own VM, created through the Machines API in the team's Fly app.
- **Docker** (`RUNNER_BACKEND=docker`): each run is a container on the server's own Docker host, created through the Engine API over its socket with `node:http`, with privileges dropped, no host mounts and resource limits.

`src/adapters/runner/select.ts` is the one place a backend is chosen. The SSH runner is removed.

## Consequences

- The protocol, the hand-back and the gate are identical on both backends, so tests cover them once.
- The docs steer teams to Fly for real use, because a container shares its host's kernel and daemon.
- Docker makes a one-machine trial possible with nothing but Docker installed.
- A remote Docker daemon over TLS is not supported; run quellbot on the Docker host.
- Adding another backend means implementing `SandboxBackend` (start, wait, status, destroy) and nothing else.

## Alternatives considered

- **Keep SSH.** Rejected: secrets on a command line, and no fresh machine per run.
- **Kubernetes Jobs.** Possible behind the same port, but a large operational surface for the small teams quellbot is for.
- **Fly only.** Simpler, but it would make trying quellbot require a Fly account and a card.
