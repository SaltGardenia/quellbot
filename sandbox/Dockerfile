# The quellbot sandbox image. One ephemeral Fly Machine per run is created from
# this image, clones the target repo, runs the Claude agent inside, and pushes
# the fix to a quarantine branch. The image carries the toolchain; all
# per-run inputs (task, tokens) arrive as environment variables at create time.
FROM node:22-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates ripgrep curl jq \
  && rm -rf /var/lib/apt/lists/*

# The agent is the real Claude Code CLI (pinned in the image, not fetched per run).
RUN npm install -g @anthropic-ai/claude-code@latest

# nftables-based egress lockdown would be added here for the hosted,
# multi-tenant posture (deny-by-default, allow gateway + registries). For a
# single-operator self-hosted deployment it is optional; documented in R11.

RUN useradd -m runner
COPY entrypoint.sh /usr/local/bin/quellbot-entrypoint
RUN chmod +x /usr/local/bin/quellbot-entrypoint

USER runner
WORKDIR /work
ENTRYPOINT ["/usr/local/bin/quellbot-entrypoint"]
