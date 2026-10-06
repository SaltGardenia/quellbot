#!/usr/bin/env bash
# quellbot sandbox entrypoint. Runs inside a throwaway sandbox: an ephemeral Fly
# Machine, or a Docker container with the Docker runner. sandbox/init.sh runs
# first, as root: it locks egress down, clones the repository, and then runs
# this script as the unprivileged run user, with every capability dropped.
#
# MODE selects the flow (default "fix"):
#   fix     - clone the repo, run the agent, hand the changed files back to the
#             control plane. Nothing is pushed from here.
#   plan    - clone the repo, run the agent read-only on a prompt, POST the
#             answer to RESULT_URL.
#   prompt  - review / CI triage / reply: run the lane CLI on a prompt, POST the
#             answer to RESULT_URL. No clone, no push.
#
# Every mode starts by fetching its task from TASK_URL: the lane, the model
# and the prompt, which the control plane renders from prompts/. This script
# holds no prompt text of its own, and untrusted text (the issue, the plan)
# reaches it only through the task, never through the environment.
#
# Inputs (env, set at sandbox-create time by the control plane):
#   TASK_URL        where to GET the task (carries a per-run token)
#   RESULT_URL      where to POST the answer, or a fix run's changed files
#   REPO            owner/repo (fix and plan)
#   BASE_BRANCH     branch to clone (fix and plan)
#   CLONE_TOKEN     short-lived, read-only GitHub token for this one repository
#   TIME_LIMIT_S    the wall clock for the whole sandbox, in seconds
#   LANE            model lane: claude (default) or codex
#   Model auth (claude lane), one of:
#     ANTHROPIC_API_KEY                           (API key)
#     CLAUDE_CODE_OAUTH_TOKEN                     (subscription OAuth)
#   Model auth (codex lane):
#     CODEX_AUTH_KIND (openai_api_key|chatgpt_token) + CODEX_AUTH_SECRET
#   QUELLBOT_EGRESS locked or open, set by init.sh (never by the server)
#   QUELLBOT_STARTED_AT when the sandbox started (epoch seconds), set by init.sh
#
# The task (JSON): {lane, model, effort?, maxTurns, maxBudgetUsd?, prompt} for
# a fix run, and {lane, model, effort?, maxTurns, maxBudgetUsd?, systemPrompt,
# userPrompt} for a plan or prompt run.
#
# Every result carries what the run used and why it stopped early, if it did:
# {costUsd, usage, problem}, next to the answer or the files.
#
# Fix output: POSTs the changed files to RESULT_URL as JSON, then prints a
# final marker
#   QUELLBOT_RESULT=<fixed|no_fix|error>
# The clone token cannot push. The control plane writes the files as a commit
# that no branch points at, runs the policy gate on its diff, and only if the
# gate passes points the run's branch at it and opens the pull request.
set -uo pipefail

fail() { echo "QUELLBOT_RESULT=error"; echo "reason: $1" >&2; exit 1; }

# --- The wall clock. TIME_LIMIT_S is how long this whole sandbox may run.
# Every step that could hang runs under `timeout` with what is left of it,
# less a reserve for reporting back, so a run stops at its limit even when the
# control plane that started it is gone. A step cut off exits with 124. The
# clock starts when the sandbox does: init.sh sets QUELLBOT_STARTED_AT before
# its own setup, so the time the lockdown and the clone take counts too. ---
STARTED_AT="${QUELLBOT_STARTED_AT:-$(date +%s)}"
bounded() { # $1 = seconds to keep in reserve, then the command
  local reserve="$1" left
  shift
  if [ -z "${TIME_LIMIT_S:-}" ]; then "$@"; return; fi
  left=$((STARTED_AT + TIME_LIMIT_S - $(date +%s) - reserve))
  [ "$left" -ge 1 ] || left=1
  timeout -k 10 "$left" "$@"
}

# The read-only clone of the run's repository into /work/repo. The init script
# calls this (as `quellbot-entrypoint clone`) while GitHub is still reachable,
# and leaves the result in /run/quellbot/clone, a file only root can write;
# without one (a sandbox that started unprivileged) the clone happens here.
# A build keeps more of the clock in reserve than a plan, for its hand-back.
clone_repo() {
  if [ -f /run/quellbot/clone ]; then
    [ "$(cat /run/quellbot/clone)" = ok ] && [ -d /work/repo/.git ]
    return
  fi
  : "${REPO:?}" "${BASE_BRANCH:?}" "${CLONE_TOKEN:?}"
  local reserve=30
  [ "${MODE:-fix}" = fix ] && reserve=60
  bounded "$reserve" git clone --depth 1 --branch "$BASE_BRANCH" \
    "https://x-access-token:${CLONE_TOKEN}@github.com/${REPO}.git" /work/repo 2>/dev/null
}
if [ "${1:-}" = clone ]; then
  clone_repo
  exit
fi

# The ChatGPT refresh token ROTATES ON EVERY USE, so a rotation the
# codex CLI performs inside this machine would die with the machine and strand
# the account on a spent token. If the control plane gave us a writeback URL,
# send the on-disk chain back at the end of the run. A 503 means the control
# plane could not store it yet, so curl retries a few times. Best-effort and
# silent: a failed writeback must never fail the run (it degrades to
# "reconnect").
codex_writeback() { # $1 = CODEX_HOME
  [ -n "${CODEX_WRITEBACK_URL:-}" ] || return 0
  [ "${CODEX_AUTH_KIND:-}" = "chatgpt_token" ] || return 0
  [ -s "$1/auth.json" ] || return 0
  jq -c '{codexAuth: .}' "$1/auth.json" 2>/dev/null \
    | curl -fsS --max-time 20 --retry 3 --retry-delay 2 -X POST -H 'Content-Type: application/json' --data @- "$CODEX_WRITEBACK_URL" >/dev/null 2>&1 || true
}

# Authenticate CODEX_HOME from CODEX_AUTH_KIND/CODEX_AUTH_SECRET. ChatGPT
# (subscription) auth is NOT `codex login --with-access-token`: that flag wants
# an "agent identity JWT" and rejects a ChatGPT session token. The supported
# headless path is the auth.json that `codex login` writes on the user's own
# machine, so we write it into CODEX_HOME directly. API keys use --with-api-key.
codex_auth() { # $1 = CODEX_HOME (already created)
  if [ "${CODEX_AUTH_KIND:-openai_api_key}" = "chatgpt_token" ]; then
    # codex hard-requires the full token set (id_token parsed as a JWT, plus
    # access_token and refresh_token). Accept the full auth.json or a bare tokens
    # object, and refuse rather than write a file codex will reject at run time.
    printf '%s' "$CODEX_AUTH_SECRET" | jq -e '
      (if .tokens then . else {OPENAI_API_KEY:null, tokens:., last_refresh:"1970-01-01T00:00:00Z"} end)
      | select(all(.tokens.id_token, .tokens.access_token, .tokens.refresh_token; type == "string"))' \
      > "$1/auth.json" 2>/dev/null || { rm -f "$1/auth.json"; return 1; }
    chmod 600 "$1/auth.json" 2>/dev/null || true
    return 0
  fi
  printf '%s' "$CODEX_AUTH_SECRET" | codex login --with-api-key >/dev/null 2>&1
}

# Fetch this run's task into TASK and read the fields every mode uses: the
# lane, the model, the codex effort, and the limits the CLI is held to (its
# turn limit, and on the claude lane with an API key its spend limit). A
# transient failure is retried; an unknown or expired task is not.
fetch_task() {
  # The header says whether init.sh locked egress down. A server that requires
  # the lockdown hands no task to a sandbox that did not, so an outdated image
  # never runs the agent on untrusted text with the network open.
  TASK="$(curl -fsS --max-time 30 --retry 3 --retry-delay 2 -H "X-Quellbot-Egress: ${QUELLBOT_EGRESS:-open}" "$TASK_URL" 2>/dev/null)" || return 1
  T_LANE="$(printf '%s' "$TASK" | jq -r '.lane // "claude"')"
  T_MODEL="$(printf '%s' "$TASK" | jq -r '.model // ""')"
  T_EFFORT="$(printf '%s' "$TASK" | jq -r '.effort // ""')"
  T_MAX_TURNS="$(printf '%s' "$TASK" | jq -r '.maxTurns // ""')"
  T_MAX_BUDGET="$(printf '%s' "$TASK" | jq -r '.maxBudgetUsd // ""')"
  BUDGET_ARGS=()
  [ -n "$T_MAX_BUDGET" ] && BUDGET_ARGS=(--max-budget-usd "$T_MAX_BUDGET")
  return 0
}

# --- What a run used, and why it stopped early. Each prints one JSON object
# for the result callback: {costUsd, usage, problem}. The problem is the limit
# the run reached (turn_limit, budget_exceeded, timed_out) or what the provider
# said about the credential (credential_invalid, rate_limited), else null. The
# control plane treats all of it as untrusted and bounds it. ---
claude_report() { # $1 = the CLI's --output-format json result, $2 = its exit status
  local out=""
  [ -s "$1" ] && out="$(jq -c --argjson rc "$2" '
    ((.result // "") | tostring) as $said
    | { costUsd: (.total_cost_usd // null),
        usage: (if (.usage | type) == "object"
                then { inputTokens: ((.usage.input_tokens // 0) + (.usage.cache_creation_input_tokens // 0) + (.usage.cache_read_input_tokens // 0)),
                       outputTokens: (.usage.output_tokens // 0) }
                else null end),
        problem: (if $rc == 124 then "timed_out"
                  elif .subtype == "error_max_turns" then "turn_limit"
                  elif .subtype == "error_max_budget_usd" then "budget_exceeded"
                  elif .api_error_status == 401 or .api_error_status == 403 then "credential_invalid"
                  elif .api_error_status == 429 then "rate_limited"
                  elif .is_error == true and ($said | test("usage limit|rate limit"; "i")) then "rate_limited"
                  elif .is_error == true and ($said | test("invalid api key|failed to authenticate|oauth token"; "i")) then "credential_invalid"
                  else null end) }' "$1" 2>/dev/null)"
  [ -n "$out" ] || out="$(jq -nc --argjson rc "$2" '{costUsd: null, usage: null, problem: (if $rc == 124 then "timed_out" else null end)}')"
  printf '%s' "$out"
}
codex_report() { # $1 = the CLI's --json event stream, $2 = its exit status
  local out=""
  [ -s "$1" ] && out="$(jq -Rsc --argjson rc "$2" '
    [split("\n")[] | fromjson? | objects] as $events
    | ([$events[] | select(.type == "turn.completed") | .usage] | last) as $u
    | ([$events[] | select(.type == "error" or .type == "turn.failed") | (.message // .error.message // "") | tostring] | join(" ")) as $said
    | { costUsd: null,
        usage: (if ($u | type) == "object" then { inputTokens: ($u.input_tokens // 0), outputTokens: ($u.output_tokens // 0) } else null end),
        problem: (if $rc == 124 then "timed_out"
                  elif ($said | test("\\b401\\b|unauthori[sz]ed|invalid_api_key|invalid api key|refresh token|token expired|token_expired"; "i")) then "credential_invalid"
                  elif ($said | test("\\b429\\b|too many requests|rate limit|usage_limit_reached|usage limit|quota"; "i")) then "rate_limited"
                  else null end) }' "$1" 2>/dev/null)"
  [ -n "$out" ] || out="$(jq -nc --argjson rc "$2" '{costUsd: null, usage: null, problem: (if $rc == 124 then "timed_out" else null end)}')"
  printf '%s' "$out"
}
problem_of() { printf '%s' "$1" | jq -r '.problem // ""' 2>/dev/null; }

# The same feature lockdown as the control plane (src/lanes/codex-cli.ts):
# elicitation surfaces ask a human something and `codex exec` has nobody to
# answer, which hangs the run outright; the rest reach outside the task.
CODEX_DISABLED=(auth_elicitation tool_call_mcp_elicitation guardian_approval
  browser_use browser_use_external browser_use_full_cdp_access
  computer_use in_app_browser plugins remote_plugin plugin_sharing
  skill_mcp_dependency_install hooks apps multi_agent multi_agent_v2
  shell_tool unified_exec shell_snapshot)

# --- Prompt mode and plan mode. Both fetch a prompt from the control plane,
# run the lane CLI, and POST the answer back with what the run used; neither
# ever pushes. They differ in ONE thing: plan mode clones the repository first
# and lets the agent READ it, because a plan written from the issue text alone
# is exactly the plausible, non-specific plan the feature exists to avoid.
#
# Always POST once so the control plane resolves promptly instead of waiting for
# its timeout; empty text with no problem is the failure signal it treats as null. ---
if [ "${MODE:-fix}" = "prompt" ] || [ "${MODE:-fix}" = "plan" ]; then
  : "${TASK_URL:?}" "${RESULT_URL:?}"
  post_result() { # $1 = text, $2 = the report JSON
    local report="${2:-}"
    [ -n "$report" ] || report='{}'
    jq -n --arg t "$1" --argjson r "$report" '{text: $t} + $r' \
      | curl -fsS --max-time 30 -X POST -H 'Content-Type: application/json' --data @- "$RESULT_URL" >/dev/null 2>&1 || true
  }

  # Plan mode reads code, so it needs the repo and read-only tools. Prompt mode
  # is self-contained (the diff or the log tail is IN the prompt), so it runs in
  # an empty directory with every tool denied.
  P_WORKDIR=/work/empty
  mkdir -p /work/empty
  if [ "$MODE" = "plan" ]; then
    if clone_repo; then
      P_WORKDIR=/work/repo
    else
      post_result ""; exit 0
    fi
  fi

  fetch_task || { post_result ""; exit 0; }
  P_SYS="$(printf '%s' "$TASK" | jq -r '.systemPrompt // ""')"
  P_USR="$(printf '%s' "$TASK" | jq -r '.userPrompt // ""')"

  P_TEXT=""
  P_REPORT=""
  if [ "$T_LANE" = "codex" ]; then
    if command -v codex >/dev/null 2>&1 && [ -n "${CODEX_AUTH_SECRET:-}" ]; then
      export CODEX_HOME=/work/codex-home
      mkdir -p "$CODEX_HOME"
      if codex_auth "$CODEX_HOME"; then
        unset CODEX_AUTH_SECRET
        # `codex exec` is an agent loop and read-only still lets it READ, so the
        # workdir decides what it can see: the clone when planning, an empty
        # directory otherwise (a self-contained prompt in the app tree turns into
        # a filesystem crawl). -s read-only keeps planning from editing anything.
        # The codex CLI has no turn or spend flag; the wall clock bounds it.
        CX=(exec --ignore-user-config -s read-only --skip-git-repo-check -C "$P_WORKDIR" --json)
        for f in "${CODEX_DISABLED[@]}"; do CX+=(--disable "$f"); done
        CX+=(-o /work/cx-out.txt)
        [ -n "$T_EFFORT" ] && CX+=(-c "model_reasoning_effort=${T_EFFORT}")
        [ -n "$T_MODEL" ] && CX+=(-m "$T_MODEL")
        CX+=(-)
        printf '%s\n\n%s' "$P_SYS" "$P_USR" | bounded 15 codex "${CX[@]}" > /work/cx-events.jsonl 2>/dev/null
        P_REPORT="$(codex_report /work/cx-events.jsonl "$?")"
        P_TEXT="$(cat /work/cx-out.txt 2>/dev/null || true)"
      fi
    fi
  else
    # The prompt is untrusted (issue text, PR diffs, CI logs) and this machine
    # holds the raw credential, so tools are denied by default rather than
    # bypassed. Planning re-allows only the READ tools it genuinely needs:
    # Bash, Write, Edit and the web tools stay denied, so an injected
    # instruction has nothing to write with and nowhere to send anything.
    if [ "$MODE" = "plan" ]; then
      DENY='Bash,Edit,Write,WebFetch,WebSearch,NotebookEdit'
      TURNS="${T_MAX_TURNS:-40}"
    else
      DENY='Bash,Read,Edit,Write,Glob,Grep,WebFetch,WebSearch,Task,TodoWrite,NotebookEdit'
      TURNS="${T_MAX_TURNS:-12}"
    fi
    cd "$P_WORKDIR"
    printf '%s' "$P_USR" | bounded 15 claude -p --output-format json --model "$T_MODEL" --max-turns "$TURNS" \
      "${BUDGET_ARGS[@]}" --disallowedTools "$DENY" \
      --append-system-prompt "$P_SYS" > /work/agent.json 2>/dev/null
    P_REPORT="$(claude_report /work/agent.json "$?")"
    # A run that errored (a rejected key, a limit) can still say "success" with
    # its error as the result; only a clean result is an answer.
    if jq -e '.subtype == "success" and .is_error != true and (.result | type == "string")' /work/agent.json >/dev/null 2>&1; then
      P_TEXT="$(jq -r '.result' /work/agent.json)"
    fi
  fi

  codex_writeback "${CODEX_HOME:-/work/codex-home}"
  post_result "$P_TEXT" "$P_REPORT"
  exit 0
fi

# --- Fix mode. ---
: "${REPO:?}" "${BASE_BRANCH:?}" "${TASK_URL:?}" "${RESULT_URL:?}" "${CLONE_TOKEN:?}"

# The task carries the build prompt the control plane rendered from
# prompts/build.md, with the issue, the plan and any maintainer guidance
# already in it, the model to run it on, and its limits.
fetch_task || fail "could not fetch the task"
LANE="$T_LANE"
MODEL="$T_MODEL"
EFFORT="$T_EFFORT"
MAX_TURNS="${T_MAX_TURNS:-40}"
PROMPT="$(printf '%s' "$TASK" | jq -r '.prompt // ""')"
unset TASK
[ -n "$PROMPT" ] || fail "the task carried no prompt"
# MODEL may be empty on the codex lane (codex picks its own default); claude requires it.
[ "$LANE" = "codex" ] || [ -n "$MODEL" ] || fail "the task named no model"

clone_repo || fail "clone failed"
cd /work/repo
# What the change is measured against, even if the agent commits on its own.
BASE_SHA="$(git rev-parse HEAD)"

# Run the agent on the selected lane. This machine or container IS the sandbox,
# so both CLIs run with their in-CLI guards bypassed: isolation comes from the
# sandbox boundary, not the CLI. The agent stops a minute before the wall
# clock, which leaves time to hand the change back.
if [ "$LANE" = "codex" ]; then
  command -v codex >/dev/null 2>&1 || fail "codex lane selected but the codex CLI is not in this sandbox image; rebuild the image or switch the repo back to the claude lane"
  : "${CODEX_AUTH_SECRET:?}"
  export CODEX_HOME=/work/codex-home
  mkdir -p "$CODEX_HOME"
  codex_auth "$CODEX_HOME" || fail "codex auth failed: for a ChatGPT subscription paste the contents of ~/.codex/auth.json (from \`codex login\`), not a raw token"
  unset CODEX_AUTH_SECRET
  # The codex CLI has no turn or spend flag; the wall clock bounds it.
  CODEX_ARGS=(exec --ignore-user-config --skip-git-repo-check -C /work/repo --dangerously-bypass-approvals-and-sandbox --json -o /work/agent-last.txt)
  [ -n "$MODEL" ] && CODEX_ARGS+=(-m "$MODEL")
  [ -n "$EFFORT" ] && CODEX_ARGS+=(-c "model_reasoning_effort=${EFFORT}")
  printf '%s' "$PROMPT" | bounded 60 codex "${CODEX_ARGS[@]}" - > /work/agent.jsonl
  AGENT_RC=$?
  REPORT="$(codex_report /work/agent.jsonl "$AGENT_RC")"
  cat /work/agent-last.txt 2>/dev/null || true
  codex_writeback "$CODEX_HOME"
else
  # Auth is the API key or subscription token the control plane put in the env.
  # The prompt goes in on stdin, so its size is not bounded by the argument limit.
  printf '%s' "$PROMPT" | bounded 60 claude -p --output-format json --permission-mode bypassPermissions \
    --max-turns "$MAX_TURNS" "${BUDGET_ARGS[@]}" --model "$MODEL" > /work/agent.json
  AGENT_RC=$?
  REPORT="$(claude_report /work/agent.json "$AGENT_RC")"
  jq -r '.result // empty' /work/agent.json 2>/dev/null || true
  jq -e '.is_error == true' /work/agent.json >/dev/null 2>&1 && AGENT_RC=1
fi

# A run stopped by a limit or by the provider hands back nothing, whatever it
# left behind, and says why. A failure nobody can explain is an error.
STOPPED="$(problem_of "$REPORT")"
if [ -n "$STOPPED" ]; then
  jq -nc --argjson r "$REPORT" '{outcome: "no_fix"} + $r' > /work/stopped.json
  curl -fsS --max-time 30 -X POST -H 'Content-Type: application/json' \
    --data-binary @/work/stopped.json "$RESULT_URL" >/dev/null 2>&1 || fail "could not report the result"
  echo "QUELLBOT_RESULT=no_fix"
  echo "stopped: $STOPPED" >&2
  exit 0
fi
[ "$AGENT_RC" -eq 0 ] || fail "agent run failed"

# Hand the change back as files: every path that differs from the base
# commit, with its git mode and its content (base64), or a deletion, and what
# the run used (REPORT). The control plane validates this, so a malformed
# upload is refused rather than guessed at.
post_fix() { # $1 = file holding the JSON body
  curl -fsS --max-time 120 -X POST -H 'Content-Type: application/json' \
    --data-binary @"$1" "$RESULT_URL" >/dev/null 2>&1
}
[ -n "${REPORT:-}" ] || REPORT='{}'
UPLOAD=/work/upload
mkdir -p "$UPLOAD"
: > "$UPLOAD/files.jsonl"
git add -A
while IFS= read -r -d '' meta && IFS= read -r -d '' path; do
  # meta is ":<old mode> <new mode> <old sha> <new sha> <status>"
  read -r old_mode new_mode _ new_sha status <<<"${meta#:}"
  if [ "$status" = "D" ]; then
    jq -nc --arg p "$path" --arg m "$old_mode" '{path:$p, deleted:true, mode:$m}'
  elif [ "$new_mode" = "160000" ]; then
    jq -nc --arg p "$path" --arg s "$new_sha" '{path:$p, deleted:false, mode:"160000", sha:$s}'
  else
    git cat-file blob "$new_sha" | base64 | tr -d '\n' > "$UPLOAD/blob" || fail "could not read ${path}"
    jq -nc --arg p "$path" --arg m "$new_mode" --rawfile c "$UPLOAD/blob" '{path:$p, deleted:false, mode:$m, content:$c}'
  fi >> "$UPLOAD/files.jsonl" || fail "could not describe ${path}"
done < <(git diff --cached --raw -z --no-renames --no-abbrev "$BASE_SHA")

if [ ! -s "$UPLOAD/files.jsonl" ]; then
  jq -nc --argjson r "$REPORT" '{outcome: "no_fix"} + $r' > "$UPLOAD/upload.json" || fail "could not build the result"
  post_fix "$UPLOAD/upload.json" || fail "could not report the result"
  echo "QUELLBOT_RESULT=no_fix"
  exit 0
fi

jq -sc --argjson r "$REPORT" '{outcome: "fixed", files: .} + $r' "$UPLOAD/files.jsonl" > "$UPLOAD/upload.json" || fail "could not build the upload"
post_fix "$UPLOAD/upload.json" || fail "could not hand the change back"

echo "QUELLBOT_RESULT=fixed"
