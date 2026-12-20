#!/usr/bin/env bash
# Prepares quellbot with Docker Compose: checks what it needs, writes .env with
# fresh secrets, and says what to do next.
#
#   ./scripts/setup.sh                                 then set PUBLIC_URL yourself
#   ./scripts/setup.sh https://quellbot.example.org    with your address
#
# It never changes a .env that exists, never prints a secret, and starts
# nothing. The same steps by hand: docs/start/quickstart.md.
set -euo pipefail

cd "$(dirname "$0")/.."
TEMPLATE=deploy/compose.env.example
IMAGE=ghcr.io/abdulmunimjemal/quellbot-sandbox

fail() {
  echo "setup: $1" >&2
  exit 1
}

PUBLIC_URL="${1:-}"
[ $# -le 1 ] || fail "expected one address at most, for example: ./scripts/setup.sh https://quellbot.example.org"
if [ -n "$PUBLIC_URL" ]; then
  PUBLIC_URL="${PUBLIC_URL%/}"
  [[ "$PUBLIC_URL" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?$ ]] ||
    fail "'$PUBLIC_URL' is not an address like https://quellbot.example.org (https, no path)."
fi
# The name Caddy gets a certificate for. Caddy serves port 443 only, so an
# address with a port of its own belongs to another proxy.
DOMAIN=
[[ "$PUBLIC_URL" =~ :[0-9]+$ ]] || DOMAIN="${PUBLIC_URL#https://}"

# 1. Nothing is written until every check has passed.
if [ -e .env ] || [ -L .env ]; then
  fail ".env already exists, so nothing was changed. Edit it by hand. Its SECRET_KEY encrypts what quellbot stored, so keep a copy if you ever replace the file."
fi
[ -f "$TEMPLATE" ] || fail "$TEMPLATE is missing. Run this from a full checkout of quellbot."
command -v openssl >/dev/null || fail "openssl is not installed. It makes the random secrets."
command -v docker >/dev/null || fail "Docker is not installed. See https://docs.docker.com/get-docker/"
COMPOSE="$(docker compose version --short 2>/dev/null)" || fail "Docker Compose is not installed. See https://docs.docker.com/compose/install/"
COMPOSE="${COMPOSE#v}"
IFS=. read -r MAJOR MINOR _ <<<"$COMPOSE"
MINOR="${MINOR%%[!0-9]*}"
if ! [[ "$MAJOR" =~ ^[0-9]+$ && "$MINOR" =~ ^[0-9]+$ ]] || ((MAJOR < 2 || (MAJOR == 2 && MINOR < 24))); then
  fail "Docker Compose $COMPOSE is too old or not recognised. quellbot needs 2.24 or newer."
fi
docker info >/dev/null 2>&1 || fail "Docker is installed but does not answer. Start it, or check that you may use it, then run this again."

VERSION="v$(sed -n 's/^  "version": "\(.*\)",$/\1/p' package.json)"
[ "$VERSION" != v ] || fail "could not read the version in package.json."

# 2. The sandbox image: published, or built here when it does not support this processor.
case "$(docker info --format '{{.Architecture}}')" in
  aarch64 | arm64) ARCH=arm64 ;;
  *) ARCH=amd64 ;;
esac
BUILD_IMAGE=
if [ "$ARCH" = arm64 ] && ! docker manifest inspect "$IMAGE:$VERSION" 2>/dev/null | grep -q '"architecture": *"arm64"'; then
  BUILD_IMAGE=1
fi

# 3. Write .env: private from the first byte, and complete before it has its name.
umask 077
TMP="$(mktemp .env.setup.XXXXXX)" || fail "could not create a file in $(pwd). Check that you may write there."
trap 'rm -f "$TMP"' EXIT
SECRET_KEY="$(openssl rand -hex 32)"
POSTGRES_PASSWORD="$(openssl rand -hex 24)"
FILLED=" "
while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in
    SECRET_KEY=) line="SECRET_KEY=$SECRET_KEY" FILLED="${FILLED}SECRET_KEY " ;;
    POSTGRES_PASSWORD=) line="POSTGRES_PASSWORD=$POSTGRES_PASSWORD" FILLED="${FILLED}POSTGRES_PASSWORD " ;;
    PUBLIC_URL=*) [ -z "$PUBLIC_URL" ] || line="PUBLIC_URL=$PUBLIC_URL" ;;
    "# DOMAIN="*) [ -z "$DOMAIN" ] || line="DOMAIN=$DOMAIN" ;;
  esac
  printf '%s\n' "$line"
done <"$TEMPLATE" >"$TMP"
if [ "$(uname -s)" = Linux ] && [ -S /var/run/docker.sock ]; then
  printf '\n# Added by scripts/setup.sh: the group that owns the Docker socket.\nDOCKER_GID=%s\n' "$(stat -c %g /var/run/docker.sock)" >>"$TMP"
fi
if [ -n "$BUILD_IMAGE" ]; then
  printf '\n# Added by scripts/setup.sh: the published image does not support this processor.\nSANDBOX_IMAGE=quellbot-sandbox:local\n' >>"$TMP"
fi
# Noted above and not searched for with grep, which would show the secrets in the
# process list.
for key in SECRET_KEY POSTGRES_PASSWORD; do
  case "$FILLED" in
    *" $key "*) ;;
    *) fail "$TEMPLATE has no empty $key line, so nothing was written." ;;
  esac
done
# A link, unlike a move, fails if .env appeared in the meantime.
ln "$TMP" .env 2>/dev/null || fail ".env could not be created, or it appeared while this ran. Nothing was changed."

# 4. What to do next.
echo "Wrote .env, readable only by you, with new secrets."
echo "Save a copy of its SECRET_KEY line in a password manager. Without it, stored credentials cannot be read."
echo
echo "Next:"
n=1
step() {
  echo "  $n. $1"
  shift
  for line in "$@"; do echo "       $line"; done
  n=$((n + 1))
}
if [ -z "$PUBLIC_URL" ]; then
  step "Give this machine a public https address, and put it in .env as PUBLIC_URL. For a trial on a laptop:" \
    "docker compose --profile tunnel up -d tunnel" \
    "docker compose logs tunnel 2>&1 | grep -o 'https://[a-z0-9-]*\\.trycloudflare\\.com' | head -1"
fi
if [ -n "$BUILD_IMAGE" ]; then
  step "Build the sandbox image (the published one is not for this processor):" "docker build -t quellbot-sandbox:local sandbox"
else
  step "Fetch the sandbox image:" "docker pull $IMAGE:$VERSION"
fi
if [ -n "$DOMAIN" ]; then
  step "Point the DNS of $DOMAIN at this machine, open ports 80 and 443, and start quellbot with a certificate:" \
    "APP_VERSION=$VERSION docker compose --profile https up -d --build" \
    "Or, behind a proxy of your own:" \
    "APP_VERSION=$VERSION docker compose up -d --build"
else
  step "Start quellbot:" "APP_VERSION=$VERSION docker compose up -d --build"
fi
step "Open ${PUBLIC_URL:-your PUBLIC_URL} and create the GitHub App."
echo
echo "The guide, from here on: https://quellbot.dev/docs/start/quickstart"
