# quellbot control plane. Runs the node:http server (dashboard + webhooks +
# model gateway) directly from TypeScript via Node's native transform, no build
# step. All secrets come from the environment (Fly secrets), never the image.
FROM node:24-slim

# The codex CLI is a native binary and validates TLS against the SYSTEM trust
# store, which node:24-slim ships empty. Without this it cannot reach OpenAI at
# all ("invalid peer certificate: UnknownIssuer") and retries forever, so a
# codex review authenticates, records the prompt, and then hangs with no reply.
# Node bundles its own CAs, which is why the claude lane and every fetch() here
# worked and hid the problem.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
# Pin the CLI: runClaude parses its --output-format json by field name, so an
# unpinned upstream release could silently change the schema and break reviews.
# Both model lanes: the Claude Code CLI (claude lane) and the OpenAI Codex CLI
# (codex lane). Reviews / CI triage / replies run on whichever lane an account picks.
RUN npm i -g pnpm@9 @anthropic-ai/claude-code@2.1.235 @openai/codex@0.149.0
# Pre-complete the CLI first-run onboarding so `claude -p` runs fast + non-interactively.
RUN printf '%s' '{"hasCompletedOnboarding":true,"bypassPermissionsModeAccepted":true,"theme":"dark"}' > /root/.claude.json

# Install only runtime deps (postgres, yaml). Dev/docs deps are skipped.
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --prod

# App source (no .env / no .pem — see .dockerignore).
COPY src ./src
# The design tokens are shared with the marketing site; the console inlines them at boot.
COPY web/assets/tokens.css ./web/assets/tokens.css
COPY scripts ./scripts

# Codex refuses to install helper binaries under a temp dir and then runs
# degraded, so each run's CODEX_HOME is created under here instead.
RUN mkdir -p /var/lib/quellbot/codex

# Stamped by the deploy workflow with the release tag; 'dev' for local builds.
ARG APP_VERSION=dev
ENV APP_VERSION=$APP_VERSION
ENV NODE_ENV=production
ENV PORT=8080
EXPOSE 8080

CMD ["node", "--experimental-transform-types", "src/server/main.ts"]
