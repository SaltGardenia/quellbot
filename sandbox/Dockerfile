# The quellbot sandbox image. One throwaway sandbox per run (an ephemeral Fly
# Machine, or a Docker container with the Docker runner) is created from this
# image, clones the target repo with a read-only token, runs the agent inside,
# and hands the changed files back to the control plane, which gates them
# before anything reaches a branch. The image carries the toolchain; all per-run inputs (task,
# tokens) arrive as environment variables at create time. It starts as root
# for the egress lockdown (init.sh), then runs the agent as the non-root
# `runner` user with no capabilities.
#
# The base image and both agent CLIs are pinned, so two builds of the same
# commit run the same Node and the same agent versions. Neither CLI has npm
# dependencies of its own (only exact-pinned platform binaries), so no lockfile
# is needed. The few apt tools below (git, curl, jq, ripgrep) are deliberately
# left to the base image's Debian release, so a rebuild picks up its security
# fixes.
#
#   Base image     pinned by digest below. Dependabot (.github/dependabot.yml)
#                  opens a pull request when node:22-slim gets a new digest.
#   Agent CLIs     the build args below. To bump one, look up the current
#                  version and change the default here:
#                    npm view @anthropic-ai/claude-code version
#                    npm view @openai/codex version
#                  Then check that `codex features list` still has every name
#                  in CODEX_DISABLED (entrypoint.sh): codex refuses to start
#                  on a name it does not know.
#                  A one-off build can also override them:
#                    docker build --build-arg CLAUDE_CODE_VERSION=x.y.z sandbox
FROM node:22-slim@sha256:43ac6c60b8f89723f746e8a92ce91abd5017e627ce1ddfe4238355d3a30b772c

ARG CLAUDE_CODE_VERSION=2.1.353
ARG CODEX_VERSION=0.179.0

RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates ripgrep curl jq \
  && rm -rf /var/lib/apt/lists/*

# Both model lanes ship in the image: the real Claude Code CLI and the OpenAI
# Codex CLI. The entrypoint picks one via the LANE env var (default claude).
RUN npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "@openai/codex@${CODEX_VERSION}" \
  && npm cache clean --force

# Deny-by-default egress. The image starts as root only so init.sh can install
# the firewall (nftables) and start the allowlisting proxy (egress-proxy.ts, as
# its own `egress` user); it then runs everything else as `runner`, with every
# capability dropped and no-new-privs set, so the agent cannot undo either.
RUN apt-get update \
  && apt-get install -y --no-install-recommends nftables \
  && rm -rf /var/lib/apt/lists/*
RUN useradd -m runner \
  && useradd --system --no-create-home --shell /usr/sbin/nologin egress \
  && mkdir -p /work && chown runner:runner /work
COPY egress-proxy.ts /usr/local/lib/quellbot/egress-proxy.ts
COPY init.sh /usr/local/bin/quellbot-init
COPY entrypoint.sh /usr/local/bin/quellbot-entrypoint
RUN chmod 755 /usr/local/bin/quellbot-init /usr/local/bin/quellbot-entrypoint \
  && chmod 644 /usr/local/lib/quellbot/egress-proxy.ts

# The working method itself is in the build prompt (prompts/build.md), which
# the control plane renders and both lanes read. The claude lane also gets a
# verifier subagent, vendored in the repo, for the method's last step. Nothing
# is fetched from a plugin marketplace, at build time or at run time.
COPY --chown=runner:runner claude-home/ /home/runner/.claude/

# Traffic the CLIs would send besides the model calls (telemetry, error
# reports, update checks) has nowhere to go with egress locked, and an
# updater has nothing to do in a pinned, throwaway image.
ENV CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1

# No USER line: init.sh needs root for the lockdown and drops to `runner`
# itself. The Docker runner starts the container as `runner` directly only
# when SANDBOX_EGRESS=open.
WORKDIR /work
ENTRYPOINT ["/usr/local/bin/quellbot-init"]
