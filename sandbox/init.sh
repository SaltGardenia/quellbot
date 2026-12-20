#!/usr/bin/env bash
# quellbot sandbox init: the first thing a sandbox runs, as root. It locks the
# network down before anything untrusted runs, then becomes an unprivileged
# user for good and hands over to the entrypoint, which can never get a
# privilege back:
#
#   1. Firewall. Only the egress proxy's own user may open a connection off
#      the machine. Every other process, the agent included, can reach
#      127.0.0.1 and ::1 and nothing else: no DNS, no direct connections.
#      (The ruleset and the reasons for each rule: sandbox/egress-proxy.ts.)
#   2. Proxy. It lets a connection through only to a host the control plane
#      named for this run (EGRESS_ALLOW), plus GitHub (EGRESS_CLONE_ALLOW)
#      until the clone is done.
#   3. Clone (fix and plan runs), as the unprivileged user, through the proxy.
#      Then GitHub is closed, so the agent cannot push the code to another
#      repository with a token someone put in an issue.
#   4. Setup (fix runs whose repository names verify.setupCommands), as the
#      unprivileged user, with an environment that holds no credential, token
#      or callback URL, and egress to the registries alone. Anything it left
#      running is stopped before the agent starts.
#   5. Drop. setpriv switches to the run user with every capability gone and
#      no-new-privs set, and runs the entrypoint.
#
# EGRESS=open (SANDBOX_EGRESS=open on the server) skips 1 and 2 with a loud
# warning; the clone and the drop still happen. A sandbox started as a
# non-root user (the Docker runner does that when egress is open) has nothing
# to set up or drop, so it runs the entrypoint directly, and refuses to if
# egress was meant to be locked.
#
# Inputs (env, set by the control plane): EGRESS (locked|open), EGRESS_ALLOW,
# EGRESS_CLONE_ALLOW, EGRESS_SETUP_ALLOW, SANDBOX_USER (who the agent runs as,
# default runner), and everything sandbox/entrypoint.sh reads.
set -uo pipefail

ENTRY=/usr/local/bin/quellbot-entrypoint
PROXY=/usr/local/lib/quellbot/egress-proxy.ts
STATE=/run/quellbot
PROXY_URL=http://127.0.0.1:3128

# The run's wall clock (TIME_LIMIT_S) counts from here, so the setup below and
# the clone are part of it; every later step the entrypoint bounds by it.
QUELLBOT_STARTED_AT="$(date +%s)"
export QUELLBOT_STARTED_AT

refuse() { echo "QUELLBOT_RESULT=error"; echo "reason: $1" >&2; exit 1; }
warn_open() { echo "egress: WARNING: egress is open (SANDBOX_EGRESS=open). This sandbox can reach any host on the internet while it holds the model credential and the clone token." >&2; }

if [ "$(id -u)" != 0 ]; then
  [ "${EGRESS:-locked}" = open ] \
    || refuse "egress lockdown needs the sandbox to start as root, and it started as $(id -un); use the quellbot sandbox image, or set SANDBOX_EGRESS=open on the server"
  warn_open
  export QUELLBOT_EGRESS=open
  exec "$ENTRY"
fi

# Who the agent runs as: a name or a uid, optionally :group. Never root.
RUN_AS="${SANDBOX_USER:-runner}"
run_user="${RUN_AS%%:*}"
run_group=""
[ "$RUN_AS" = "$run_user" ] || run_group="${RUN_AS#*:}"
if [[ "$run_user" =~ ^[0-9]+$ ]]; then RUN_UID="$run_user"; else RUN_UID="$(id -u "$run_user" 2>/dev/null)" || refuse "there is no user ${run_user} in this image"; fi
if [ -z "$run_group" ]; then RUN_GID="$(id -g "$run_user" 2>/dev/null || echo "$RUN_UID")"
elif [[ "$run_group" =~ ^[0-9]+$ ]]; then RUN_GID="$run_group"
else RUN_GID="$(getent group "$run_group" | cut -d: -f3)"; fi
[ -n "$RUN_GID" ] || refuse "there is no group ${run_group} in this image"
[ "$RUN_UID" != 0 ] || refuse "the agent never runs as root; set SANDBOX_USER to another user"
RUN_HOME="$(getent passwd "$RUN_UID" | cut -d: -f6)"
[ -n "$RUN_HOME" ] || RUN_HOME=/work
[ "$(stat -c %u /work)" = "$RUN_UID" ] || chown "$RUN_UID:$RUN_GID" /work || refuse "could not hand /work to the run user"

# Every later step runs through this: the run user, no supplementary groups,
# no capabilities (the bounding set too, so nothing can be regained), and
# no-new-privs, so no setuid binary or file capability can add one.
DROP=(setpriv --reuid="$RUN_UID" --regid="$RUN_GID" --clear-groups --inh-caps=-all --bounding-set=-all --no-new-privs --)

mkdir -p "$STATE" && chmod 755 "$STATE" || refuse "could not create ${STATE}"

if [ "${EGRESS:-locked}" = open ]; then
  warn_open
  QUELLBOT_EGRESS=open
else
  [ -n "${EGRESS_ALLOW:-}" ] || refuse "the server named no egress allowlist; this sandbox image is newer than the server, so upgrade the server"
  PROXY_UID="$(id -u egress 2>/dev/null)" || refuse "this image has no egress user; rebuild it from sandbox/Dockerfile"
  rules_error="$(node "$PROXY" rules "$PROXY_UID" | nft -f - 2>&1 >/dev/null)" \
    || refuse "could not install the egress firewall (${rules_error:-nft failed}); the kernel needs nftables, and a Docker runner needs the capabilities quellbot asks for"
  # The firewall must hold for the run user before anything else happens. A
  # direct connection to a public address has to fail, and at once.
  if "${DROP[@]}" timeout 5 bash -c 'exec 3<>/dev/tcp/1.1.1.1/443' 2>/dev/null; then
    refuse "the egress firewall did not take effect"
  fi

  # The proxy holds no secret: it starts from an empty environment.
  setpriv --reuid="$PROXY_UID" --regid="$PROXY_UID" --clear-groups --inh-caps=-all --bounding-set=-all --no-new-privs -- \
    env -i PATH="$PATH" EGRESS_ALLOW="$EGRESS_ALLOW" EGRESS_CLONE_ALLOW="${EGRESS_CLONE_ALLOW:-}" EGRESS_CLONE_DONE_FILE="$STATE/clone" \
    EGRESS_SETUP_ALLOW="${EGRESS_SETUP_ALLOW:-}" EGRESS_SETUP_FILE="$STATE/setup" \
    node "$PROXY" serve &
  for _ in $(seq 1 100); do
    (exec 3<>/dev/tcp/127.0.0.1/3128) 2>/dev/null && break
    sleep 0.1
  done
  (exec 3<>/dev/tcp/127.0.0.1/3128) 2>/dev/null || refuse "the egress proxy did not start"

  export HTTPS_PROXY="$PROXY_URL" https_proxy="$PROXY_URL" HTTP_PROXY="$PROXY_URL" http_proxy="$PROXY_URL"
  export NO_PROXY=localhost,127.0.0.1,::1 no_proxy=localhost,127.0.0.1,::1
  unset ALL_PROXY all_proxy
  QUELLBOT_EGRESS=locked
fi

# The clone, while GitHub is still reachable. Its result is left where the
# entrypoint reads it (and where the proxy looks to close GitHub): a file
# only root can write.
case "${MODE:-fix}" in
  fix | plan)
    if HOME="$RUN_HOME" "${DROP[@]}" "$ENTRY" clone; then echo ok > "$STATE/clone"; else echo failed > "$STATE/clone"; fi
    ;;
esac

# The repository's setup commands (verify.setupCommands in its quellbot.yml,
# from the default branch), for a build whose clone worked. They come from the
# run's task, fetched here as root, and run apart from the run: as the run
# user, through the entrypoint's `setup`, with only the command environment
# (no credential, no token, no callback URL; nothing of root's can be read
# either), and while $STATE/setup exists the proxy lets them reach the
# registries and nothing else. Whatever they leave running is killed before
# that ends, so none of it is around when the agent starts with the
# credential. The results stay in a file only root can write, for the
# entrypoint to report.
run_setup() {
  local commands
  commands="$(curl -fsS --max-time 30 --retry 3 --retry-delay 2 -H "X-Quellbot-Egress: ${QUELLBOT_EGRESS}" "${TASK_URL:-}" 2>/dev/null \
    | jq -c '.setupCommands // [] | if type == "array" then . else [] end' 2>/dev/null)"
  [ -n "$commands" ] && [ "$commands" != '[]' ] || return 0
  printf '%s' "$commands" > "$STATE/setup-commands.json" && chmod 644 "$STATE/setup-commands.json" || return 0
  local cmd_env=() kv
  while IFS= read -r -d '' kv; do cmd_env+=("$kv"); done < <(HOME="$RUN_HOME" "$ENTRY" command-env)
  : > "$STATE/setup"
  HOME="$RUN_HOME" "${DROP[@]}" env -i "${cmd_env[@]}" TIME_LIMIT_S="${TIME_LIMIT_S:-}" QUELLBOT_STARTED_AT="$QUELLBOT_STARTED_AT" \
    "$ENTRY" setup > "$STATE/setup.json"
  chmod 644 "$STATE/setup.json"
  "${DROP[@]}" bash -c 'kill -KILL -1' 2>/dev/null
  rm -f "$STATE/setup"
}
if [ "${MODE:-fix}" = fix ] && [ "$(cat "$STATE/clone" 2>/dev/null)" = ok ]; then
  run_setup
fi

export QUELLBOT_EGRESS HOME="$RUN_HOME"
exec "${DROP[@]}" "$ENTRY"
