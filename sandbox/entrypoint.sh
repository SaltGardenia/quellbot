#!/usr/bin/env bash
# quellbot sandbox entrypoint. Runs inside an ephemeral Fly Machine.
#
# Inputs (env, set at machine-create time by the control plane):
#   REPO            owner/repo
#   BASE_BRANCH     branch to clone
#   RESULT_BRANCH   branch to push the fix to (a quarantine branch)
#   ISSUE_NUMBER, ISSUE_TITLE, ISSUE_BODY, GUIDANCE
#   MODEL           model id to pin (e.g. claude-sonnet-5; empty on codex = codex default)
#   CLONE_TOKEN     short-lived GitHub installation token (clone + push)
#   LANE            model lane: claude (default) or codex
#   EFFORT          codex reasoning effort (low|medium|high); codex lane only
#   Model auth (claude lane), one of:
#     ANTHROPIC_BASE_URL + ANTHROPIC_AUTH_TOKEN   (via the quellbot gateway)
#     CLAUDE_CODE_OAUTH_TOKEN                     (direct, subscription OAuth)
#   Model auth (codex lane):
#     CODEX_AUTH_KIND (openai_api_key|chatgpt_token) + CODEX_AUTH_SECRET
#
# Output: pushes the committed fix to RESULT_BRANCH and prints a final marker
#   QUELLBOT_RESULT=<fixed|no_fix|error>
# The control plane fetches the branch diff, runs the policy gate, then opens
# the PR (or deletes the branch on failure).
set -uo pipefail

fail() { echo "QUELLBOT_RESULT=error"; echo "reason: $1" >&2; exit 1; }

: "${REPO:?}" "${BASE_BRANCH:?}" "${RESULT_BRANCH:?}" "${ISSUE_NUMBER:?}" "${CLONE_TOKEN:?}"
LANE="${LANE:-claude}"
# MODEL may be empty on the codex lane (codex picks its own default); claude requires it.
[ "$LANE" = "codex" ] || : "${MODEL:?}"

# Free-text fields may arrive base64-encoded (the SSH runner does this so
# arbitrary issue text can never be shell-injected). Env values win if set.
ISSUE_TITLE="${ISSUE_TITLE:-$(printf '%s' "${TITLE_B64:-}" | base64 -d 2>/dev/null || true)}"
ISSUE_BODY="${ISSUE_BODY:-$(printf '%s' "${BODY_B64:-}" | base64 -d 2>/dev/null || true)}"
GUIDANCE="${GUIDANCE:-$(printf '%s' "${GUIDANCE_B64:-}" | base64 -d 2>/dev/null || true)}"

REMOTE="https://x-access-token:${CLONE_TOKEN}@github.com/${REPO}.git"
git clone --depth 1 --branch "$BASE_BRANCH" "$REMOTE" /work/repo 2>/dev/null || fail "clone failed"
cd /work/repo

# The claude sandbox image ships a 'verifier' subagent; codex reviews its own diff.
VERIFY_LINE="use the 'verifier' subagent to review your git diff, and address anything it flags."
[ "$LANE" = "codex" ] && VERIFY_LINE="review your full git diff adversarially and address anything questionable."

PROMPT="You are an autonomous senior engineer fixing a bug to resolve a GitHub issue in THIS repository. Follow the quellbot-fix discipline.

Issue #${ISSUE_NUMBER}: ${ISSUE_TITLE:-}
${ISSUE_BODY:-}
${GUIDANCE:+Maintainer guidance (trusted): ${GUIDANCE}}

Method:
1. Understand the code and the repo's own conventions (CLAUDE.md / AGENTS.md / neighbouring code) before changing anything.
2. Reproduce the bug and pin the root cause.
3. Make the SMALLEST change that fixes the root cause. No unrelated refactors, renames, or reformatting.
4. If the project has tests, run them and make them pass; add a test that covers the bug when it is sensible.
5. Before finishing, ${VERIFY_LINE}

Hard rules:
- NEVER modify anything under .github/ (CI and workflow files are off limits).
- Respect the repository's existing conventions and style.
- If you cannot fix it confidently, make no changes and explain why.

When finished, summarize the root cause and your fix in two or three sentences."

# Run the agent on the selected lane. This Fly machine (or the deployer's own
# SSH host) IS the sandbox, so both CLIs run with their in-CLI guards bypassed:
# isolation comes from the machine boundary, not the CLI.
if [ "$LANE" = "codex" ]; then
  command -v codex >/dev/null 2>&1 || fail "codex lane selected but the codex CLI is not in this sandbox image; rebuild the image or switch the repo back to the claude lane"
  : "${CODEX_AUTH_SECRET:?}"
  export CODEX_HOME=/work/codex-home
  mkdir -p "$CODEX_HOME"
  LOGIN_FLAG="--with-api-key"
  [ "${CODEX_AUTH_KIND:-openai_api_key}" = "chatgpt_token" ] && LOGIN_FLAG="--with-access-token"
  printf '%s' "$CODEX_AUTH_SECRET" | codex login "$LOGIN_FLAG" >/dev/null 2>&1 || fail "codex login failed (bad credential?)"
  unset CODEX_AUTH_SECRET
  CODEX_ARGS=(exec --ignore-user-config --skip-git-repo-check -C /work/repo --dangerously-bypass-approvals-and-sandbox)
  [ -n "${MODEL:-}" ] && CODEX_ARGS+=(-m "$MODEL")
  [ -n "${EFFORT:-}" ] && CODEX_ARGS+=(-c "model_reasoning_effort=${EFFORT}")
  printf '%s' "$PROMPT" | codex "${CODEX_ARGS[@]}" - || fail "agent run failed"
else
  # Auth comes from the gateway (ANTHROPIC_BASE_URL + ANTHROPIC_AUTH_TOKEN) or a
  # direct subscription token, whichever the control plane provided in the env.
  claude -p "$PROMPT" --permission-mode bypassPermissions --max-turns 40 --model "$MODEL" \
    || fail "agent run failed"
fi

if [ -z "$(git status --porcelain)" ]; then
  echo "QUELLBOT_RESULT=no_fix"
  exit 0
fi

git config user.name "quellbot"
git config user.email "quellbot@users.noreply.github.com"
git add -A
git commit -q -m "fix: resolve issue #${ISSUE_NUMBER}"
git push --force "$REMOTE" "HEAD:refs/heads/${RESULT_BRANCH}" 2>/dev/null || fail "push failed"

echo "QUELLBOT_RESULT=fixed"
