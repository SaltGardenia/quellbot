#!/usr/bin/env bash
# quellbot sandbox entrypoint. Runs inside an ephemeral Fly Machine.
#
# Inputs (env, set at machine-create time by the control plane):
#   REPO            owner/repo
#   BASE_BRANCH     branch to clone
#   RESULT_BRANCH   branch to push the fix to (a quarantine branch)
#   ISSUE_NUMBER, ISSUE_TITLE, ISSUE_BODY, GUIDANCE
#   MODEL           model id to pin (e.g. claude-sonnet-5)
#   CLONE_TOKEN     short-lived GitHub installation token (clone + push)
#   Model auth, one of:
#     ANTHROPIC_BASE_URL + ANTHROPIC_AUTH_TOKEN   (via the quellbot gateway)
#     CLAUDE_CODE_OAUTH_TOKEN                     (direct, subscription OAuth)
#
# Output: pushes the committed fix to RESULT_BRANCH and prints a final marker
#   QUELLBOT_RESULT=<fixed|no_fix|error>
# The control plane fetches the branch diff, runs the policy gate, then opens
# the PR (or deletes the branch on failure).
set -uo pipefail

fail() { echo "QUELLBOT_RESULT=error"; echo "reason: $1" >&2; exit 1; }

: "${REPO:?}" "${BASE_BRANCH:?}" "${RESULT_BRANCH:?}" "${ISSUE_NUMBER:?}" "${MODEL:?}" "${CLONE_TOKEN:?}"

# Free-text fields may arrive base64-encoded (the SSH runner does this so
# arbitrary issue text can never be shell-injected). Env values win if set.
ISSUE_TITLE="${ISSUE_TITLE:-$(printf '%s' "${TITLE_B64:-}" | base64 -d 2>/dev/null || true)}"
ISSUE_BODY="${ISSUE_BODY:-$(printf '%s' "${BODY_B64:-}" | base64 -d 2>/dev/null || true)}"
GUIDANCE="${GUIDANCE:-$(printf '%s' "${GUIDANCE_B64:-}" | base64 -d 2>/dev/null || true)}"

REMOTE="https://x-access-token:${CLONE_TOKEN}@github.com/${REPO}.git"
git clone --depth 1 --branch "$BASE_BRANCH" "$REMOTE" /work/repo 2>/dev/null || fail "clone failed"
cd /work/repo

PROMPT="You are an autonomous senior engineer fixing a bug to resolve a GitHub issue in THIS repository. Follow the quellbot-fix discipline.

Issue #${ISSUE_NUMBER}: ${ISSUE_TITLE:-}
${ISSUE_BODY:-}
${GUIDANCE:+Maintainer guidance (trusted): ${GUIDANCE}}

Method:
1. Understand the code and the repo's own conventions (CLAUDE.md / AGENTS.md / neighbouring code) before changing anything.
2. Reproduce the bug and pin the root cause.
3. Make the SMALLEST change that fixes the root cause. No unrelated refactors, renames, or reformatting.
4. If the project has tests, run them and make them pass; add a test that covers the bug when it is sensible.
5. Before finishing, use the 'verifier' subagent to review your git diff, and address anything it flags.

Hard rules:
- NEVER modify anything under .github/ (CI and workflow files are off limits).
- Respect the repository's existing conventions and style.
- If you cannot fix it confidently, make no changes and explain why.

When finished, summarize the root cause and your fix in two or three sentences."

# Run the agent. Auth comes from the gateway (ANTHROPIC_BASE_URL +
# ANTHROPIC_AUTH_TOKEN) or a direct subscription token, whichever the control
# plane provided in the environment.
claude -p "$PROMPT" --permission-mode bypassPermissions --max-turns 40 --model "$MODEL" \
  || fail "agent run failed"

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
