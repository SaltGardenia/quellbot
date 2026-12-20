#!/usr/bin/env bash
# Build and push the quellbot sandbox image to your Fly registry, and make sure
# the sandbox app exists. Run once (and again whenever the image changes).
#
#   ./scripts/fly-deploy.sh [app]
#
# The sandbox app name comes from the first argument, else FLY_SANDBOX_APP,
# else defaults to "<your user name>-quellbot-sandbox". Fly app names are
# global, so pick one that is yours.
#
# Prereqs: Docker running, flyctl installed and `fly auth login` done.
set -euo pipefail

DEFAULT_APP="$(printf '%s' "${USER:-me}" | tr '[:upper:]' '[:lower:]')-quellbot-sandbox"
APP="${1:-${FLY_SANDBOX_APP:-$DEFAULT_APP}}"
IMAGE="registry.fly.io/${APP}:latest"
HERE="$(cd "$(dirname "$0")/.." && pwd)"

command -v flyctl >/dev/null || { echo "flyctl not installed (brew install flyctl)"; exit 1; }
docker info >/dev/null 2>&1 || { echo "Docker daemon not running"; exit 1; }

# App just hosts ephemeral machines + the image; it runs no long-lived service.
fly apps create "$APP" 2>/dev/null || echo "app $APP already exists"

fly auth docker
docker build --platform linux/amd64 -t "$IMAGE" "$HERE/sandbox"
docker push "$IMAGE"

DIGEST="$(docker inspect --format='{{index .RepoDigests 0}}' "$IMAGE" 2>/dev/null || echo "$IMAGE")"

echo
echo "Sandbox image pushed:"
echo "  ${DIGEST}"
echo
echo "Give it to your quellbot server (step 6 of docs/deploy/fly.md):"
echo
echo "  fly secrets set -a <your-quellbot-app> \\"
echo "    FLY_SANDBOX_APP='${APP}' \\"
echo "    SANDBOX_IMAGE_DIGEST='${DIGEST}' \\"
echo "    FLY_API_TOKEN=\"\$(fly tokens create org <your-org> --name quellbot-runner --expiry 8760h)\""
echo
echo "Upgrading? Only SANDBOX_IMAGE_DIGEST changes. Do not use 'fly auth token':"
echo "that one is your personal login and can do everything you can."
