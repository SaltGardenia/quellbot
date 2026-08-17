# quellbot control plane. Runs the node:http server (dashboard + webhooks +
# model gateway) directly from TypeScript via Node's native transform, no build
# step. All secrets come from the environment (Fly secrets), never the image.
FROM node:24-slim

WORKDIR /app
RUN npm i -g pnpm@9

# Install only runtime deps (postgres, yaml). Dev/docs deps are skipped.
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --prod

# App source (no .env / no .pem — see .dockerignore).
COPY src ./src
COPY scripts ./scripts

ENV NODE_ENV=production
ENV PORT=8080
EXPOSE 8080

CMD ["node", "--experimental-transform-types", "src/server/main.ts"]
