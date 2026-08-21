# The quellbot sandbox image. One ephemeral Fly Machine per run is created from
# this image, clones the target repo, runs the Claude agent inside, and pushes
# the fix to a quarantine branch. The image carries the toolchain; all
# per-run inputs (task, tokens) arrive as environment variables at create time.
FROM node:22-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates ripgrep curl jq \
  && rm -rf /var/lib/apt/lists/*

# Both model lanes ship in the image: the real Claude Code CLI and the OpenAI
# Codex CLI. The entrypoint picks one via the LANE env var (default claude).
RUN npm install -g @anthropic-ai/claude-code@latest @openai/codex@0.149.0

# nftables-based egress lockdown would be added here for the hosted,
# multi-tenant posture (deny-by-default, allow gateway + registries). For a
# single-operator self-hosted deployment it is optional; documented in R11.

RUN useradd -m runner
COPY entrypoint.sh /usr/local/bin/quellbot-entrypoint
RUN chmod +x /usr/local/bin/quellbot-entrypoint

# quellbot's house methodology: a fix-discipline skill, a verifier subagent,
# and the official Claude Code plugins (code-review + language servers) enabled
# via settings. First-party + offline-friendly (see design/DESIGN + methodology).
COPY --chown=runner:runner claude-home/ /home/runner/.claude/

USER runner
# Best-effort pre-fetch of the official plugins so runs don't pay for it. If the
# builder can't reach the marketplace, enabledPlugins fetches them at run time.
RUN claude plugin marketplace add anthropics/claude-plugins-official 2>/dev/null || true; \
    claude plugin install code-review@claude-plugins-official -y --scope user 2>/dev/null || true; \
    claude plugin install typescript-lsp@claude-plugins-official -y --scope user 2>/dev/null || true; \
    claude plugin install pyright-lsp@claude-plugins-official -y --scope user 2>/dev/null || true

WORKDIR /work
ENTRYPOINT ["/usr/local/bin/quellbot-entrypoint"]
