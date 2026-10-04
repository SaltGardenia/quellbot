# Deploy with Docker

If you would rather run quellbot on a server you already have, Docker Compose runs the whole thing: the server, Postgres, and the runner containers that do the model work. This page covers the compose file, the environment it needs, how runs are started on the same host, and what to change before exposing it to the internet.

::: info This page is being written
The full Docker Compose guide is still to come. What is here today is the **Docker runner**: how quellbot starts a container for each run on the Docker host, what that costs you in isolation, and every setting it reads.
:::

## The Docker runner

A runner is where the model work happens: plans, builds, reviews, replies and CI triage. The quellbot server never runs a model itself. With the Docker runner, the server asks the Docker Engine on its own host to start a fresh container from the [sandbox image](https://github.com/abdulmunimjemal/quellbot/tree/main/sandbox) for every run, and the container is deleted when the run ends.

It exists so you can try quellbot on one machine, or run it for a small team, without a Fly.io account. For a team that depends on quellbot, [Fly.io](/deploy/fly) is the recommended runner; the next sections say why.

Both runners speak the same protocol (see [Architecture](/understand/architecture#runners)), so every feature works on either one. Only how a sandbox is started differs.

### What happens for each run

```mermaid
sequenceDiagram
  participant S as quellbot server
  participant D as Docker Engine
  participant C as Runner container
  S->>D: pull the sandbox image (only if missing)
  S->>D: create a container (env, limits, runner network)
  S->>D: attach to its output, then start it
  C->>S: fetch the task (plans, reviews, replies, CI triage)
  C->>C: run Claude Code or Codex with your credential
  C->>S: post the answer (or, for a build, the files it changed)
  S->>D: remove the container
```

1. The server talks to the Docker Engine API over its socket (`/var/run/docker.sock` unless `DOCKER_HOST` says otherwise).
2. It pulls the sandbox image the first time it is missing, and creates the runner network the first time it is missing.
3. It creates one container with the run's inputs in its environment, attaches to its output, and starts it.
4. The container clones the repository if the run needs the code, runs the model CLI with your credential, and reports back: a prompt run posts its answer to the server, a build posts the files it changed. The container's clone token is read-only, so it cannot push; the server runs the files through the policy gate and only then writes them to a branch.
5. The container is removed when it exits, and killed and removed if it reaches its time limit first.

### Security: read this before you choose it

The Docker runner is simpler to set up than Fly, and weaker in three ways. These are properties of Docker itself, not bugs quellbot can fix.

::: danger Access to the Docker socket is root on that host
To start containers, the quellbot server needs the Docker socket. Anything that can use that socket can start a privileged container that mounts the host's filesystem, which is full root access to the machine. So a compromise of the quellbot server is a compromise of the host. Run quellbot on a machine (or VM) dedicated to it, not next to other services or data you care about.
:::

- **Containers share the host's kernel.** A runner container is isolated by Linux namespaces and cgroups, not by a separate kernel. A kernel exploit from inside a container reaches the host. On Fly, every run is its own Firecracker microVM with its own kernel, which is a much stronger boundary.
- **Egress is not locked down.** A runner container can reach anything the host can reach: the internet, your local network, the other containers on the runner network (including the quellbot server), and, on a cloud VM, the provider's metadata endpoint. The container holds your model credential and a short-lived clone token while it runs, so an agent that a malicious issue or pull request manages to steer could send them somewhere. Deny-by-default egress is planned for both runners and tracked in [issue #127](https://github.com/abdulmunimjemal/quellbot/issues/127). Until it lands, only let quellbot work on repositories whose issue and pull request authors you would trust with that credential, and prefer a credential you can revoke quickly.

What the Docker runner does enforce on every container:

| Control | Setting |
| --- | --- |
| Deleted when it exits | `AutoRemove` |
| Memory, with no swap on top | `DOCKER_RUNNER_MEMORY_MB` (default 1024) |
| CPU | `DOCKER_RUNNER_CPUS` (default 1) |
| Process count | `DOCKER_RUNNER_PIDS` (default 512) |
| Wall-clock limit | the run's own timeout; the container is killed at its deadline, and one left behind by a server restart is removed on the next run |
| No host mounts | no bind mounts and no volumes, so the Docker socket is never inside a runner |
| No privileges | every Linux capability dropped, `no-new-privileges`, never privileged |
| Non-root | the sandbox image runs as its `runner` user; the server warns in its log if an image would run as root |
| Its own network | containers join a dedicated bridge network (`DOCKER_RUNNER_NETWORK`) instead of the default one |
| Secrets | passed only in the environment of the create call: never on a command line, never in a label, and redacted from anything the server logs |

Anyone who can run `docker inspect` on the host can read a running container's environment, secrets included. With socket access that person is already root on the host, so this adds no new exposure, but it is one more reason to keep the host to quellbot alone.

On a cloud VM, you can at least keep runners away from the metadata endpoint with a host firewall rule. Find the runner network's subnet with `docker network inspect quellbot-runners`, then:

```bash
# Drop traffic from runner containers to the cloud metadata service.
sudo iptables -I DOCKER-USER -s <runner-subnet> -d 169.254.169.254 -j DROP
```

This is a partial mitigation, not the egress lockdown.

### Why Fly.io is recommended

- **A separate kernel per run.** Each run is a Firecracker microVM, so an escape from the agent's sandbox does not land on a machine that also runs your server and database.
- **No root-equivalent socket.** The server holds a Fly API token scoped to your sandbox app, not root on the machine it runs on.
- **Compute outside your server.** Runs do not compete with the server for CPU and memory, and many can run at once.
- **You pay per second** for each run's machine, and nothing when quellbot is idle.

Choose the Docker runner when you want to try quellbot on one machine, or when a small team accepts the trade-offs above on a host dedicated to quellbot.

### Set it up

1. Set `RUNNER_BACKEND=docker` on the quellbot server.
2. Give the server the Docker socket. If the server itself runs in a container, mount the socket into it. The server image runs as the unprivileged `node` user, so on Linux also add the group that owns the socket (`stat -c %g /var/run/docker.sock` prints its id).
3. Put the server on the runner network, so containers can reach it by its service name, and tell it that address with `RUNNER_CALLBACK_URL`.

The runner-related part of a compose file looks like this:

```yaml [docker-compose.yml]
services:
  quellbot:
    environment:
      RUNNER_BACKEND: docker
      # Where runner containers reach the server: its service name on the runner network.
      RUNNER_CALLBACK_URL: http://quellbot:8080
    volumes:
      # Root-equivalent access to this host: see "Security" above.
      - /var/run/docker.sock:/var/run/docker.sock
    group_add:
      - "${DOCKER_GID}" # the socket's group id on Linux
    networks: [default, runners]

networks:
  runners:
    name: quellbot-runners # must match DOCKER_RUNNER_NETWORK
```

If the server runs directly on the host instead of in a container, leave out the volume and the network, and set `RUNNER_CALLBACK_URL=http://host.docker.internal:8788` (with the server's own port). Runner containers get a `host.docker.internal` entry that points at the host, on Linux as well as on Docker Desktop. The server must then listen on an address the Docker bridge can reach, not only on `127.0.0.1`.

The callback URLs carry each run's token, so plain `http` is accepted only for an address that stays on the host: a single-word service name, `localhost`, `host.docker.internal`, or a private or loopback IP. Anything else must be `https`. Every run that uses the model starts with a callback (a build starts with its plan), so with no usable callback URL plans, builds, reviews, replies and CI triage are all off, and the server log says why at boot.

### Check it worked

When the server starts, its log shows the runner and where containers call back to:

```text
  runner: docker
  docker runner: image ghcr.io/abdulmunimjemal/quellbot-sandbox:latest, network quellbot-runners, 1 CPU, 1024 MB, callbacks to http://quellbot:8080
```

A line starting with `[runner]` right after it means something is wrong (the socket cannot be reached, or the callback URL will not work) and says what. During a run, `docker ps --filter label=dev.quellbot.runner` lists the runner containers; there is one per run in progress, and none once it ends.

::: tip Troubleshooting
- **`cannot reach Docker`**: the socket is not mounted, or the server user is not in the socket's group.
- **Plans and reviews never arrive, builds work**: runner containers cannot reach `RUNNER_CALLBACK_URL`. Check that the server is on the runner network and that the URL uses its service name and container port.
- **A run fails with no clear reason**: the server logs the last 40 lines of a failed container's output, with secrets redacted. Set `DOCKER_RUNNER_LOGS=all` to stream every line while you debug.
- **The image is out of date**: the runner pulls an image only when it is missing. Pin a tag in `SANDBOX_IMAGE`, or run `docker pull` for the image you use after each upgrade.
:::

### Environment variables

| Variable | Default | What it does |
| --- | --- | --- |
| `RUNNER_BACKEND` | `fly-machines` | Set to `docker` to use the Docker runner for every account on this server. |
| `DOCKER_HOST` | `unix:///var/run/docker.sock` | Where the Docker Engine listens: `unix:///path/to/socket`, or `tcp://host:port` without TLS. A remote daemon over TLS is not supported; run quellbot on the Docker host instead. |
| `SANDBOX_IMAGE` | `ghcr.io/abdulmunimjemal/quellbot-sandbox:latest` | The sandbox image each container starts from. To build your own: `docker build -t quellbot-sandbox:local sandbox`, then set `SANDBOX_IMAGE=quellbot-sandbox:local`. |
| `RUNNER_CALLBACK_URL` | `PUBLIC_URL` | Where runner containers reach the server. Plain `http` only for an address on the host (see above). The Fly runner uses it too, and needs `https`. |
| `DOCKER_RUNNER_NETWORK` | `quellbot-runners` | The bridge network runner containers join. Created if it does not exist. |
| `DOCKER_RUNNER_CPUS` | `1` | CPUs per container. Fractions such as `1.5` are allowed. |
| `DOCKER_RUNNER_MEMORY_MB` | `1024` | Memory per container, in MB. There is no swap on top. |
| `DOCKER_RUNNER_PIDS` | `512` | The most processes one container may run. |
| `DOCKER_RUNNER_USER` | the image's user | Run containers as this user (for example `1001:1001`) instead of the one the image names. Only needed for your own image if it runs as root. |
| `DOCKER_RUNNER_LOGS` | failed runs only | Set to `all` to stream every line of container output to the server log (redacted). Otherwise only the last 40 lines of a failed run are logged. |

Fly settings (`FLY_API_TOKEN`, `FLY_SANDBOX_APP`, `SANDBOX_IMAGE_DIGEST`) and Fly connections in the console are ignored while `RUNNER_BACKEND=docker`.
