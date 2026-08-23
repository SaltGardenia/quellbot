# quellbot control plane. Runs the node:http server (dashboard + webhooks +
# model gateway) directly from TypeScript via Node's native transform, no build
# step. All secrets come from the environment (Fly secrets), never the image.
FROM node:24-slim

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
COPY scripts ./scripts

# Codex refuses to install helper binaries under a temp dir and then runs
# degraded, so each run's CODEX_HOME is created under here instead.
RUN mkdir -p /var/lib/quellbot/codex

ENV NODE_ENV=production
ENV PORT=8080
EXPOSE 8080

CMD ["node", "--experimental-transform-types", "src/server/main.ts"]
