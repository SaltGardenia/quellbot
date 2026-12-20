# How a run works

A run is one piece of work quellbot does for you: a plan, a build, a review, a CI triage, a reply. Every one of them starts from a webhook, does its model work on a throwaway runner, and ends with the control plane posting to GitHub after checking what came back.

This page follows each kind of run through the code, with a sequence diagram per flow, and ends with the states a build moves through. [Architecture](/understand/architecture) describes the parts; the [Use it](/use/plan-and-build) pages describe what you see.

## What every run has in common

Whatever the feature, the same steps happen before any model is called:

1. **The webhook is verified and claimed.** The signature is checked on the raw body, the delivery id is recorded so a replay starts nothing, and an installation whose owner the instance does not serve is ignored. GitHub gets its `202` before any work starts.
2. **The preamble resolves the target.** `webhookTarget` in `src/features/shared/preamble.ts` finds the repository, the installation and the installation account, links them, and stops when the account turned the feature off or the repository is disabled in the console.
3. **The engine is resolved.** `resolveEngine` in `src/features/shared/engine.ts` picks the lane (Claude or Codex) and the model for this repository, refreshes a ChatGPT sign-in if the lane needs one, loads the repository's `AGENTS.md` (or `CLAUDE.md`) from the base branch, and asks for a runner. If there is no credential or no runner, the feature is **off** for this account: nothing runs, and the log says why.
4. **The model work happens on a runner.** Either a prompt run (fetch a prompt, answer it) or a fix run (clone, change, hand the files back).
5. **The control plane decides what to post.** The model only ever returns data. JSON is parsed and repaired once if it is malformed, findings are placed against the real diff, a fix is gated. Only then does the control plane write to GitHub with its own token.

```mermaid
flowchart TB
  w["Webhook"] --> v["Verify,<br/>dedupe, owner"]
  v --> p["Preamble:<br/>account, switch,<br/>repo enabled"]
  p --> e["Engine:<br/>lane, credential,<br/>model, runner"]
  e -- none --> off["Off, logged"]
  e --> r["Runner:<br/>model work"]
  r --> c["Control plane:<br/>validate, gate"]
  c --> g["GitHub"]
  class c accent
```

## The plan

A slug on a new issue (`quell:`, `build:` or `fix:` by default) or a `/build` comment starts the build feature, `src/features/build/index.ts`. Planning is not optional: every triggered issue gets a plan posted before any code is written.

```mermaid
sequenceDiagram
  autonumber
  actor M as Maintainer
  participant GH as GitHub
  participant CP as Control plane
  participant R as Runner
  participant AI as Model

  M->>GH: open "fix: ..." issue
  GH->>CP: issues.opened webhook
  CP->>CP: verify, dedupe, route
  CP->>GH: actor's permission?
  GH-->>CP: write
  CP->>GH: read quellbot.yml (default branch)
  CP->>CP: mint read-only clone token<br/>(this repository, contents: read)
  CP->>CP: register plan task (id + token)
  CP->>R: start sandbox, MODE=plan
  R->>GH: git clone with the clone token
  R->>CP: GET TASK_URL
  CP-->>R: system prompt + fenced issue
  R->>AI: plan (read-only tools, 40 turns)
  AI-->>R: plan text
  R->>CP: POST RESULT_URL
  CP->>R: destroy sandbox
  CP->>GH: post "quellbot · plan"
  alt auto-build off and not /build
    CP-->>GH: wait for /build
  else auto-build on, or /build
    CP->>CP: continue to the build
  end
```

What the code checks, in order, before any tokens are spent:

| Check | Where | When it fails |
| --- | --- | --- |
| The repository has a runner and the lane has a credential | `runners.resolve`, `resolveRunCredential` | A comment on the issue says what is missing, for example "There is no **Fly.io runner** for this repository". |
| The actor has write, maintain or admin permission | `resolveActorPermission` then `canTrigger` | Nothing is posted. The log says `@<login> lacks write access; nothing started`. An unreadable permission counts as none. |
| No plan is already being written for this issue | `planningNow` | The second trigger is dropped: `already planning; coalescing`. |
| A metered account is under its monthly cap | `t.overCap()` | "This account has reached its **monthly cap**, so I did not start a run." and a console alert; the log says `monthly cap reached; not planning`. |
| A plan already exists | `findPlan` | An automatic trigger stops (`a plan already exists; waiting for /build`); `/build` reuses the plan. |

The actor is the issue's author for a slug, and the commenter for `/build`. The planning run clones the repository so the plan names real files, but its tools are limited to reading: `Bash`, `Edit`, `Write`, web fetch and web search are denied on the Claude lane, and the Codex lane runs `codex exec` with `-s read-only` and its shell and plugin features disabled.

## The build

The build is the one run that changes code, so it has the most checks around it. Since the hand-back protocol, **the runner holds no token that can write**: it hands its files to the control plane, which writes them as a commit no branch points at, gates that commit's diff, and only then moves the branch.

```mermaid
sequenceDiagram
  autonumber
  participant CP as Control plane
  participant DB as Postgres
  participant R as Runner
  participant AI as Model
  participant GH as GitHub

  CP->>GH: issue open? quellbot.yml valid? permission?
  CP->>DB: monthly spend under the cap?
  CP->>DB: insert run if no active run for this issue
  CP->>GH: progress comment "Queued"
  CP->>CP: render the build prompt (issue and plan fenced),<br/>open a fix slot (id + token)
  CP->>R: start sandbox: credential, clone token,<br/>TASK_URL, RESULT_URL
  R->>CP: GET TASK_URL
  CP-->>R: the build prompt, the model,<br/>the repository's setup and test commands
  R->>GH: git clone (read-only token)
  R->>R: setup commands (registries only,<br/>no credential in their environment)
  R->>AI: implement the plan, run tests,<br/>verifier subagent reviews the diff
  AI-->>R: edits in the working tree
  R->>R: test commands again, on the change
  R->>CP: POST /runner/fix/id: changed files<br/>(path, mode, base64 content), test results
  CP->>CP: check the upload's shape
  R-->>CP: exits, sandbox destroyed
  CP->>CP: refuse on sight: workflows, CODEOWNERS,<br/>other hard-deny paths, symlinks, submodules
  CP->>GH: write tree + commit on the base SHA<br/>(no branch points at it)
  CP->>GH: compare base...commit
  GH-->>CP: GitHub's own diff
  CP->>CP: policy gate on that diff
  alt gate passes
    CP->>GH: point quellbot/issue-N at the commit
    CP->>GH: open the pull request
    CP->>GH: progress comment "Pull request opened"
  else gate blocks
    CP->>GH: progress comment "Blocked by policy"
    Note over CP,GH: No branch moved. No pull request.
  end
```

Step by step, with the file that does each part:

1. **Trigger evaluation** (`src/orchestrator/trigger.ts`). The issue must be open and not a pull request. `.github/quellbot.yml` on the default branch must validate. The actor's permission is checked again. A Claude credential (the account's, or the deployment's `MODEL_CREDENTIAL`) must be configured; today this check applies on the Codex lane too. The month's metered spend must be under the cap. Then the run is inserted only if the issue has no active run, so a second trigger is **coalesced** instead of starting a twin. Every verdict is recorded in `trigger_events`.
2. **Acknowledge.** The progress comment is posted before the machine exists, because creating one takes seconds and the issue should not look ignored.
3. **Prepare** (`src/orchestrator/run.ts`). The run moves to `preparing`, the base commit is pinned, and then to `running`.
4. **The sandbox works** (`sandbox/entrypoint.sh`, fix mode). The control plane has already rendered the build prompt from `prompts/build.md` for the repository's lane (`buildPrompt` in `src/prompts/build.ts`): the issue and the plan are fenced as data, and only a maintainer's `/build` text is an instruction. The sandbox fetches that prompt and the model from `TASK_URL` (the issue and the plan never travel in its environment), clones the base branch with the read-only token, runs the repository's [`verify.setupCommands`](/configure/quellbot-yml#verify-setupcommands) if it names any (as the unprivileged user, with no credential in their environment and only the registries reachable), and runs the CLI: `claude -p --permission-mode bypassPermissions --max-turns 40`, or `codex exec --dangerously-bypass-approvals-and-sandbox`. The sandbox itself is the boundary, so the CLI's own prompts are off.
5. **The hand-back.** The sandbox lists every path that differs from the base commit with its git mode, leaving out what the setup commands made, then runs the repository's [`verify.testCommands`](/configure/quellbot-yml#verify-testcommands) again on the change, and posts the files and each command's exit status as JSON to `RESULT_URL` (up to 16 MB, at most 1000 entries). The pull request body lists each command as passed, failed or timed out. `parseFixUpload` in `src/adapters/runner/fix-upload.ts` refuses anything malformed: an absolute path, `..`, a `.git` segment, an unknown mode, content that is not base64. No files means `no_fix`.
6. **Refuse on sight.** `splitUpload` takes out hard-deny paths, new symlinks and new submodules before anything is written. They are never sent to GitHub, not even as an unreferenced object; they reach the gate as changes so it blocks the run and says why. An upload of more than 40 files is not written at all.
7. **Stage** (`stageCommit` in `src/adapters/github/rest-client.ts`). The control plane writes the rest as a tree and a commit whose parent is the pinned base. No ref points at it.
8. **Gate** (`runPolicyGate` in `src/domain/policy.ts`). The gate reads GitHub's own diff of that commit, not the runner's account of it, and checks hard-deny paths, symlinks and submodules, `paths.deny` and `paths.allow`, the file and line limits, binary size, and secret-shaped strings on added lines. See [Security model](/understand/security#the-policy-gate).
9. **Publish.** Only a branch matching `quellbot/<name>`, never the default branch and never the base, may be moved. The control plane creates `quellbot/issue-N` at the commit, or force-updates it when an earlier attempt exists, and opens the pull request with `Fixes #N` in the body.
10. **Finish.** Every exit, success or failure, goes through one `finish` function that records the terminal state, edits the progress comment a last time and revokes the run's token.

A low-confidence answer, a run that changed nothing, or a crash never reaches the gate: it ends as `no_fix` or `error` with an explanation on the issue.

## The review

A pull request opened, reopened or marked ready, a push to it, or a `/review` comment starts `src/features/review/index.ts`. A review is a prompt run: the diff travels inside the prompt, so the sandbox needs no clone and has every tool denied.

```mermaid
sequenceDiagram
  autonumber
  actor A as Author
  participant GH as GitHub
  participant CP as Control plane
  participant R as Runner
  participant AI as Model

  A->>GH: open or push to a PR
  GH->>CP: pull_request webhook
  CP->>CP: verify, dedupe, route
  CP->>CP: skip drafts, quellbot/ branches, bots,<br/>metered accounts over the cap
  CP->>GH: 👀 and "Reading the diff"
  CP->>GH: PR, files, quellbot.yml (base branch),<br/>failing checks, linked issue
  opt re-review
    CP->>GH: compare before...after and the base branch<br/>(a rebase reviews the whole PR),<br/>list quellbot's open threads
  end
  CP->>R: review task (diff fenced as data)
  R->>AI: review (no tools, 12 turns)
  AI-->>R: findings as JSON
  R-->>CP: result
  CP->>CP: parse JSON, repair or re-ask once
  opt re-review
    CP->>R: which old threads are fixed?
    R-->>CP: thread ids
    CP->>GH: resolve those threads (only quellbot's)
  end
  CP->>CP: place each finding on a diff line,<br/>or move it to the summary
  CP->>GH: review with inline comments and verdict
  CP->>GH: edit the summary comment in place
  opt re-review
    CP->>GH: post "quellbot re-review" delta
  end
```

What keeps a review honest:

- **The model returns JSON, not actions.** `src/features/shared/model-json.ts` repairs malformed JSON and re-asks once; if that fails too, the comment says the model answered but not with a readable review. A run that never answers gets [a different comment](/help/troubleshooting#a-review-failed), because the cause is usually the sandbox or the credential.
- **Positions are checked.** `placeFindings` in `src/features/review/positions.ts` checks every finding's file and line against the lines the diff shows. A finding off the diff snaps to the line it quotes when that line is nearby, and otherwise becomes a general note in the summary.
- **Only offered threads are resolved.** A thread id the model returns is used only if it was one of quellbot's own open threads that it was shown.
- **Large diffs are split.** A diff over about 28,000 characters is reviewed in parts and summarised across them (see [PR review](/use/pr-review#large-pull-requests)).

A `/review` from someone without write access is ignored before anything is posted (`/review from @someone, who lacks write access; ignored`), unless the repository sets `review.allowAnyCommenter` on its default branch. The automatic review on a new pull request has no such check.

Replies (`@quellbot` and `/explain`) take the same permission, and follow the same shape with `src/features/reply/index.ts`: a prompt run with the diff, the pull request text and the thread so far, answered as a comment in the same place.

## CI triage

A GitHub Actions run that completes with `failure` starts `src/features/ci-triage/index.ts`.

```mermaid
sequenceDiagram
  autonumber
  participant GH as GitHub
  participant CP as Control plane
  participant R as Runner
  participant AI as Model

  GH->>CP: workflow_run.completed (failure)
  CP->>CP: verify, dedupe, route
  CP->>CP: CI triage on? under the cap?
  CP->>GH: jobs of the run
  GH-->>CP: failed jobs and steps
  CP->>GH: logs of the first failed job
  CP->>GH: open PR for the head commit?
  alt an open PR
    CP->>GH: PR title and diff
  else no PR (a deploy on main)
    CP->>GH: the commit and its diff
  end
  CP->>R: triage task (logs and diff fenced)
  R->>AI: explain the failure (no tools)
  AI-->>R: triage text
  R-->>CP: result
  alt CI on a pull request
    CP->>GH: comment on the PR
  else CD on a commit
    CP->>GH: commit comment
  end
```

Triage never pushes a fix and never re-runs a job. A run with no failed job (a cancelled one, for example) is skipped.

## The states of a build

A build run is a row in `runs` that only ever moves forward. The allowed transitions are one table, `src/domain/state-machine.ts`, and every store checks a transition against it, so a run can never go back from `pr_opened` to `running`.

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> preparing
  preparing --> running
  running --> policy_check: files handed back
  policy_check --> publishing: gate passed
  publishing --> pr_opened
  running --> no_fix: no change, or low confidence
  running --> error: sandbox crashed or timed out
  running --> budget_exceeded
  running --> provider_error
  policy_check --> policy_blocked: gate refused
  policy_check --> error: nothing to publish or unsafe branch
  publishing --> error: GitHub refused the write
  pr_opened --> [*]
  no_fix --> [*]
  policy_blocked --> [*]
  error --> [*]
  budget_exceeded --> [*]
  provider_error --> [*]
```

| State | The progress comment says | What happened |
| --- | --- | --- |
| `queued`, `preparing`, `running`, `publishing` | **quellbot is working on this** with a checklist | The run is in progress. |
| `pr_opened` | **Pull request opened** with a link | The change passed the gate and the pull request is open. |
| `no_fix` | **No confident fix found** | The sandbox changed nothing, or the agent was not confident. Says what was investigated. |
| `policy_blocked` | **Blocked by policy** | The gate refused the change. No branch was moved and no pull request was opened. |
| `error` | **Errored** | The sandbox crashed without reporting why, a restart interrupted the run, or something unexpected failed. |
| `timeout` | **timeout** | The runner stopped the agent at `run.timeoutMinutes` and reported it. Nothing was published. |
| `budget_exceeded` | **Budget exceeded** | The runner stopped the agent at its spend limit or its turn limit (`MAX_MODEL_CALLS_PER_RUN`). Nothing was published. |
| `provider_error` | **Model provider error** | The provider rejected the credential or rate-limited it, as the runner reported; a credential alert or a rate-limit alert is raised too. |

A restart while a run is active ends it as `error` at the next boot, with "This run was interrupted by a restart/deploy and did not finish. Re-trigger to try again." on its comment.

::: check
1. Open an issue titled `fix: <something small>` as someone with write access.
2. The log shows `[build] <owner>/<repo>#<n> via slug_pattern by @<you>`, then a `quellbot · plan` comment appears.
3. With auto-build on, the log shows `[build] trigger verdict: accepted`, the progress comment ticks through its steps, and ends with `[build] terminal: pr_opened (PR #<n>)`.
4. The new pull request's branch is `quellbot/issue-<n>`, and its first line is `Fixes #<n>`.
:::

::: trouble
**"Your `.github/quellbot.yml` is invalid, so I did not start a run."** `.github/quellbot.yml` on the default branch does not validate, or is not valid YAML. The build checks the file before it plans, so nothing was planned; the comment names the first problem. Fix it against the [reference](/configure/quellbot-yml), then comment `/build`.

**The run ends "Errored" with "The agent crashed before producing a result."** The sandbox exited without handing anything back: it crashed, could not clone, hit `run.timeoutMinutes`, or its image is older than the server and does not know the hand-back protocol. Look for the `[runner]` line with the reason, and make sure the sandbox image comes from the same release as the server.

**The run ends "Blocked by policy".** The change touched a protected or denied path, was too large, or added a secret-shaped line. The progress comment says how many rules fired; the run's page in the console lists each rule and the path it fired on (they are recorded in `policy_verdict` on its `runs` row).

More symptoms are in [Troubleshooting](/help/troubleshooting).
:::
