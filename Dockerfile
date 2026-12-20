# quellbot control plane. Runs the node:http server (console, webhooks, runner
# callbacks) directly from TypeScript, which Node runs by stripping the types:
# no build step. All secrets come from the environment (Fly secrets), never the image.
#
# This image never runs a model or an agent CLI: that happens on runners, from
# the separate image in sandbox/. So it ships neither the Claude Code CLI nor
# the Codex CLI, and it runs as an unprivileged user.

# The runtime dependencies (postgres, yaml), installed in a stage of their own
# so pnpm, its store and its cache stay out of the image. Corepack runs the
# pnpm that package.json pins in packageManager, the version that wrote the
# lockfile, and --frozen-lockfile refuses to install anything the lockfile does
# not name, so two builds of the same commit get the same dependencies.
# --prod leaves out the dev and docs tooling (TypeScript, Biome, VitePress).
# Neither runtime dependency has a build script; --ignore-scripts, as in CI,
# keeps pnpm from failing on the docs tooling's esbuild script, which it
# still fetches into its store but never links here.
FROM node:24-slim AS deps
WORKDIR /app
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable pnpm
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --prod --frozen-lockfile --ignore-scripts

FROM node:24-slim

WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./

# App source (no .env / no .pem, see .dockerignore).
COPY src ./src
# The one script an operator runs inside the image: migrations ahead of a
# deploy. The docs and benchmark scripts are development tools and stay out.
COPY scripts/migrate.ts ./scripts/migrate.ts
# Every model prompt, read at boot by src/prompts (a missing file fails the boot).
COPY prompts ./prompts

# The release tag: passed by the deploy workflow, by `fly deploy --build-arg` and
# by docker-compose.yml. 'dev' when nobody passes one.
ARG APP_VERSION=dev
ENV APP_VERSION=$APP_VERSION
ENV NODE_ENV=production
ENV PORT=8080
EXPOSE 8080

# The node image's built-in unprivileged user. The app only reads /app, which
# stays owned by root, so a compromised process cannot rewrite its own code.
USER node

CMD ["node", "src/server/main.ts"]
