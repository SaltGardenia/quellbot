# Deploy with Docker

If you would rather run quellbot on a server you already have, Docker Compose runs the whole thing on one machine: Postgres, the quellbot server, and the runner containers that do the model work. This page covers the compose file, the settings it reads, HTTPS in front of it, day-to-day operation, and then the Docker runner itself: how it starts a container per run, what that costs you in isolation, and every setting it reads.

::: tip Docker or Fly?
Docker Compose is the quickest way to try quellbot, and fine for a small team on a machine dedicated to it. For a team that depends on quellbot, [Fly.io](/deploy/fly) is the recommended path: each run gets its own VM instead of a container on your server. [Why Fly.io is recommended](#why-fly-io-is-recommended) explains the difference.
:::

## Docker Compose

```mermaid
flowchart TB
  subgraph host["One machine, dedicated to quellbot"]
    direction TB
    C["caddy (optional)<br/>:80 :443, Let's Encrypt"] --> Q
    subgraph def["network: default"]
      Q["quellbot<br/>:8080"]
      P[("postgres<br/>volume pgdata")]
    end
    subgraph run["network: quellbot-runners"]
      R1[runner container]
      R2[runner container]
    end
    Q -- "/var/run/docker.sock" --> D[Docker Engine]
    D -. starts and removes .-> R1 & R2
    R1 & R2 -- "http://quellbot:8080 callbacks" --> Q
  end
  GH[GitHub] --> C
```

The repository's [`docker-compose.yml`](https://github.com/abdulmunimjemal/quellbot/blob/main/docker-compose.yml) defines:

| Service | What it does |
| --- | --- |
| `postgres` | Postgres 16 with a named volume `pgdata` and a `pg_isready` healthcheck. Published on `127.0.0.1:5433` only, for backups and `psql` on the host. Runner containers cannot reach it: they are not on its network. |
| `quellbot` | The server, built from the repository's `Dockerfile`. Waits for a healthy database, mounts the Docker socket, joins both networks, and is healthy only when `/healthz` answers (which needs the database). Published on `127.0.0.1:8080` unless you say otherwise. |
| `caddy` | Optional, profile `https`: a reverse proxy that gets and renews a Let's Encrypt certificate for `DOMAIN`. |
| `tunnel` | Optional, profile `tunnel`: a Cloudflare quick tunnel that gives a laptop a public `https` address, for trials. |

Runner containers are not a service: the server starts one per run through the socket and removes it when the run ends. They join the `quellbot-runners` network, where they reach the server at `http://quellbot:8080` (`RUNNER_CALLBACK_URL`, set in the compose file).

### Set it up

**1. Get the files and the settings template.**

```sh
git clone https://github.com/abdulmunimjemal/quellbot.git
cd quellbot
cp deploy/compose.env.example .env
chmod 600 .env
```

Or run `./scripts/setup.sh https://quellbot.example.com` instead of the `cp` and step 2: it checks Docker, writes `.env` with fresh secrets and your domain, and prints the next commands. It never changes a `.env` you already have.

**2. Fill in the first block of `.env`.**

```ini [.env]
PUBLIC_URL=https://quellbot.example.com
SECRET_KEY=<openssl rand -hex 32>
POSTGRES_PASSWORD=<openssl rand -hex 24>
# Linux only: stat -c %g /var/run/docker.sock
DOCKER_GID=999
# With the https profile:
DOMAIN=quellbot.example.com
```

The template, [`deploy/compose.env.example`](https://github.com/abdulmunimjemal/quellbot/blob/main/deploy/compose.env.example), explains every line. Two rules for the file: one `KEY=value` per line with no quotes, and no `$` in values (Compose would read it as a variable).

**3. Pull the sandbox image**, so the first run does not wait for a large download. The server starts runs from the image published for its own release, tagged `v` plus the `version` in `package.json`:

::: code-group

```sh [Intel or AMD machine]
VERSION="v$(sed -n 's/^  "version": "\(.*\)",$/\1/p' package.json)"   # the release you checked out
docker pull "ghcr.io/abdulmunimjemal/quellbot-sandbox:$VERSION"
```

```sh [Apple Silicon Mac or ARM server]
# The images published so far, up to v0.11.0, are for Intel and AMD only.
docker build -t quellbot-sandbox:local sandbox
echo "SANDBOX_IMAGE=quellbot-sandbox:local" >> .env
```

:::

**4. Start it.** `APP_VERSION` is the version the server reports about itself. It is built into the image, so a later `docker compose up -d` keeps it: pass it only with `--build`, and leave it out of `.env`, where it would go stale at the next upgrade.

::: code-group

```sh [With Caddy and your domain]
VERSION="v$(sed -n 's/^  "version": "\(.*\)",$/\1/p' package.json)"
APP_VERSION="$VERSION" docker compose --profile https up -d --build
```

```sh [Behind a proxy of your own]
VERSION="v$(sed -n 's/^  "version": "\(.*\)",$/\1/p' package.json)"
APP_VERSION="$VERSION" docker compose up -d --build
```

:::

**5. Create the GitHub App.** With no App settings at all the server starts in setup mode; open `PUBLIC_URL` and it shows the setup page. Follow [Create the GitHub App](/deploy/github-app), paste the block it prints into `.env`, and run `docker compose up -d` again so the server reads it.

**6. Check it.**

```sh
docker compose exec quellbot node src/cli/quellbot.ts doctor
```

See [Check a deployment](/deploy/doctor). Then sign in, connect a model, and open a `quell:` issue, as in the [quickstart](/start/quickstart#_7-sign-in-and-connect-a-model-2-minutes).

### HTTPS

GitHub only delivers webhooks to an address it can reach, and the console's cookies are only `Secure` on `https`. Three ways to get there:

- **The `https` profile.** Point `DOMAIN`'s DNS at the machine, open ports 80 and 443, set `DOMAIN` and `PUBLIC_URL=https://<DOMAIN>`, and start with `--profile https`. Caddy gets the certificate on its first request and renews it; certificates live in the `caddy_data` volume.
- **Your own proxy** (nginx, Traefik, a cloud load balancer). Proxy to `127.0.0.1:8080`, or set `BIND=0.0.0.0` if the proxy is on another machine and firewall the port. See [Domains and HTTPS](/deploy/domains).
- **The `tunnel` profile**, for a trial on a laptop. Its address changes whenever the tunnel container restarts, so do not use it for a team.

### Run it

| Task | Command |
| --- | --- |
| See what is running | `docker compose ps` |
| Follow the server log | `docker compose logs -f quellbot` |
| Restart after changing `.env` | `docker compose up -d` (recreates what changed) |
| See runs in progress | `docker ps --filter label=dev.quellbot.runner` |
| A shell in the database | `docker compose exec postgres psql -U quellbot quellbot` |
| Back up the database | `docker compose exec -T postgres pg_dump -U quellbot -Fc quellbot > quellbot-$(date +%F).dump` (see [Backups](/deploy/backups)) |
| Upgrade | `git pull`, back up, get the new sandbox image, rebuild (see [Upgrading](/deploy/upgrading) for the commands) |
| Stop, keeping the data | `docker compose down` |

`docker compose down -v` also deletes the database volume. Do not run it on an install you want to keep.

### Use an external database

Set `DATABASE_URL` in `.env` to any Postgres 16 or newer, and the server uses it instead of the bundled one. The `postgres` service still starts; to drop it, remove it and the server's `depends_on` from your copy of the compose file. See [Database](/deploy/database).

### Troubleshooting Compose

::: trouble
**`quellbot` keeps restarting.** `docker compose logs quellbot` says why. The usual causes: `quellbot cannot start: N settings need fixing`, followed by one line per missing or malformed setting (a webhook secret or App ID set on its own, before the App exists, is one of them); or `database migration failed` (see [Upgrading](/deploy/upgrading#if-a-migration-fails)).

**`quellbot` stays `unhealthy`.** `/healthz` returns `503` while the database does not answer. Check `docker compose ps postgres` and its log.

**The setup page shows `quellbot.example.com`.** `.env` still has the example `PUBLIC_URL`. Set your own address before you create the App, then run `docker compose up -d`.

**The setup page shows `http://localhost:8788`.** `PUBLIC_URL` is not in `.env`, or `.env` is not next to `docker-compose.yml`, which is where Compose looks for it.

**You changed `POSTGRES_PASSWORD` and the server cannot connect.** The password is only read when the volume is first created. Put the old value back, or change it inside Postgres (`ALTER USER quellbot PASSWORD '...'`) to match.

**`cannot reach Docker at the default socket (connect EACCES ...)`.** The server's user is not in the socket's group. On Linux set `DOCKER_GID` to `stat -c %g /var/run/docker.sock` and `docker compose up -d`.

**`docker compose up` complains about `env_file`.** Compose older than 2.24 does not know `required: false`. Update Docker, or make sure `.env` exists.

**Port 5433 or 8080 is already taken.** Another service uses it. Set `QUELLBOT_PORT` in `.env` for the server; for Postgres, change the published port in your copy of the compose file.

**Caddy cannot get a certificate.** DNS for `DOMAIN` does not point at this machine yet, or ports 80 and 443 are closed. `docker compose logs caddy` shows Let's Encrypt's answer.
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
  C->>S: fetch the task (its prompt)
  C->>C: run Claude Code or Codex with your credential
  C->>S: post the answer (or, for a build, the files it changed)
  S->>D: remove the container
```

1. The server talks to the Docker Engine API over its socket (`/var/run/docker.sock` unless `DOCKER_HOST` says otherwise).
2. It pulls the sandbox image the first time it is missing, and creates the runner network the first time it is missing.
3. It creates one container with your credential and the run's callback URLs in its environment, attaches to its output, and starts it.
4. The container fetches its prompt from the server, clones the repository if the run needs the code, runs the model CLI with your credential, and reports back: a prompt run posts its answer to the server, a build posts the files it changed. The container's clone token is read-only, so it cannot push; the server runs the files through the policy gate and only then writes them to a branch.
5. The container is removed when it exits, and killed and removed if it reaches its time limit first.

### Security: read this before you choose it

The Docker runner is simpler to set up than Fly, and weaker in three ways. These are properties of Docker itself, not bugs quellbot can fix.

::: danger Access to the Docker socket is root on that host
To start containers, the quellbot server needs the Docker socket. Anything that can use that socket can start a privileged container that mounts the host's filesystem, which is full root access to the machine. So a compromise of the quellbot server is a compromise of the host. Run quellbot on a machine (or VM) dedicated to it, not next to other services or data you care about.
:::

- **Containers share the host's kernel.** A runner container is isolated by Linux namespaces and cgroups, not by a separate kernel. A kernel exploit from inside a container reaches the host. On Fly, every run is its own Firecracker microVM with its own kernel, which is a much stronger boundary.
- **Egress is locked inside the container, not by the host.** As on Fly, the sandbox image's init script installs a firewall in the container's own network namespace and an allowlisting proxy, so the agent can reach its model provider, the server's callback URL and, for a build, the registries in `SANDBOX_EGRESS_REGISTRIES`; `github.com` only while the repository is cloned; and nothing else: not the internet, not your local network, not the other containers on the runner network, not a cloud metadata endpoint, not DNS. To install the firewall the container starts as root with four capabilities (`NET_ADMIN`, `SETUID`, `SETGID`, `SETPCAP`, plus `CHOWN` when `DOCKER_RUNNER_USER` is set); the init script drops all of them, and switches to the unprivileged user, before the agent starts. The host kernel needs nftables support, which every current Linux distribution and Docker Desktop have. See [Runner egress](/understand/security#runner-egress) for exactly what is allowed and what it does not stop.

What the Docker runner does enforce on every container:

| Control | Setting |
| --- | --- |
| Deleted when it exits | `AutoRemove` |
| Memory, with no swap on top | `DOCKER_RUNNER_MEMORY_MB` (default 1024) |
| CPU | `DOCKER_RUNNER_CPUS` (default 1) |
| Process count | `DOCKER_RUNNER_PIDS` (default 512) |
| Wall-clock limit | the run's own timeout; the container is killed at its deadline, and one left behind by a server restart is removed on the next run |
| No host mounts | no bind mounts and no volumes, so the Docker socket is never inside a runner |
| No privileges for the agent | every Linux capability dropped and `no-new-privileges` set, never privileged. With egress locked, the container keeps the setup capabilities above only until the init script drops them |
| Non-root | the agent runs as the image's `runner` user, or `DOCKER_RUNNER_USER`; it never runs as root |
| Deny-by-default egress | the firewall and proxy above; `SANDBOX_EGRESS=open` turns them off, starts the container as the run user with no capability at all, and logs a warning at boot |
| Its own network | containers join a dedicated bridge network (`DOCKER_RUNNER_NETWORK`) instead of the default one |
| Secrets | passed only in the environment of the create call: never on a command line, never in a label, and redacted from anything the server logs |

Anyone who can run `docker inspect` on the host can read a running container's environment, secrets included. With socket access that person is already root on the host, so this adds no new exposure, but it is one more reason to keep the host to quellbot alone.

On a cloud VM, a host firewall rule is a cheap second layer that holds even with `SANDBOX_EGRESS=open`. Find the runner network's subnet with `docker network inspect quellbot-runners`, then:

```bash
# Drop traffic from runner containers to the cloud metadata service.
sudo iptables -I DOCKER-USER -s <runner-subnet> -d 169.254.169.254 -j DROP
```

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

The repository's compose file does all three. If you write your own, the runner-related part looks like this:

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
  docker runner: image ghcr.io/abdulmunimjemal/quellbot-sandbox:v0.11.0, network quellbot-runners, 1 CPU, 1024 MB, callbacks to http://quellbot:8080
```

A line starting with `[runner]` right after it means something is wrong (the socket cannot be reached, or the callback URL will not work) and says what. During a run, `docker ps --filter label=dev.quellbot.runner` lists the runner containers; there is one per run in progress, and none once it ends.

::: tip Troubleshooting
- **`cannot reach Docker`**: the socket is not mounted, or the server user is not in the socket's group.
- **Plans and reviews never arrive, builds work**: runner containers cannot reach `RUNNER_CALLBACK_URL`. Check that the server is on the runner network and that the URL uses its service name and container port.
- **A run fails with no clear reason**: the server logs the last 40 lines of a failed container's output, with secrets redacted. Set `DOCKER_RUNNER_LOGS=all` to stream every line while you debug.
- **The image is out of date**: the runner pulls an image only when it is missing. By default it uses the sandbox of the server's own release, so an upgrade to a new release pulls the new image by itself. If you set `SANDBOX_IMAGE` to a moving tag such as `:latest`, run `docker pull` for it after each upgrade.
:::

### Environment variables

| Variable | Default | What it does |
| --- | --- | --- |
| `RUNNER_BACKEND` | `fly-machines` | Set to `docker` to use the Docker runner for every account on this server. |
| `DOCKER_HOST` | `unix:///var/run/docker.sock` | Where the Docker Engine listens: `unix:///path/to/socket`, or `tcp://host:port` without TLS. A remote daemon over TLS is not supported; run quellbot on the Docker host instead. |
| `SANDBOX_IMAGE` | `ghcr.io/abdulmunimjemal/quellbot-sandbox:v<version>`, the sandbox of the server's own release | The sandbox image each container starts from. To build your own: `docker build -t quellbot-sandbox:local sandbox`, then set `SANDBOX_IMAGE=quellbot-sandbox:local`. |
| `RUNNER_CALLBACK_URL` | `PUBLIC_URL` | Where runner containers reach the server. Plain `http` only for an address on the host (see above). The Fly runner uses it too, and needs `https`. |
| `DOCKER_RUNNER_NETWORK` | `quellbot-runners` | The bridge network runner containers join. Created if it does not exist. |
| `DOCKER_RUNNER_CPUS` | `1` | CPUs per container. Fractions such as `1.5` are allowed. |
| `DOCKER_RUNNER_MEMORY_MB` | `1024` | Memory per container, in MB. There is no swap on top. |
| `DOCKER_RUNNER_PIDS` | `512` | The most processes one container may run. |
| `DOCKER_RUNNER_USER` | the image's user | Run containers as this user (for example `1001:1001`) instead of the one the image names. Only needed for your own image if it runs as root. |
| `DOCKER_RUNNER_LOGS` | failed runs only | Set to `all` to stream every line of container output to the server log (redacted). Otherwise only the last 40 lines of a failed run are logged. |

Fly settings (`FLY_API_TOKEN`, `FLY_SANDBOX_APP`, `SANDBOX_IMAGE_DIGEST`) and Fly connections in the console are ignored while `RUNNER_BACKEND=docker`.
