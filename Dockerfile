# quellbot control plane. Runs the node:http server (console, webhooks, runner
# callbacks) directly from TypeScript via Node's native transform, no build
# step. All secrets come from the environment (Fly secrets), never the image.
#
# This image never runs a model or an agent CLI: that happens on runners, from
# the separate image in sandbox/. So it ships neither the Claude Code CLI nor
# the Codex CLI, and it runs as an unprivileged user.
FROM node:24-slim

WORKDIR /app
RUN npm i -g pnpm@9

# Install only runtime deps (postgres, yaml). Dev/docs deps are skipped.
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --prod

# App source (no .env / no .pem, see .dockerignore).
COPY src ./src
COPY scripts ./scripts
# Every model prompt, read at boot by src/prompts (a missing file fails the boot).
COPY prompts ./prompts

# Stamped by the deploy workflow with the release tag; 'dev' for local builds.
ARG APP_VERSION=dev
ENV APP_VERSION=$APP_VERSION
ENV NODE_ENV=production
ENV PORT=8080
EXPOSE 8080

# The node image's built-in unprivileged user. The app only reads /app, which
# stays owned by root, so a compromised process cannot rewrite its own code.
USER node

CMD ["node", "--experimental-transform-types", "src/server/main.ts"]
