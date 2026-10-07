# Plan and build

This is quellbot's main job: turning an issue into a pull request. It always writes a plan first and posts it on the issue, then implements that plan in a throwaway runner machine and opens a pull request for you to review. It never merges.

Use it for work you would hand to a capable teammate with a clear ticket: a bug with a reproduction, a small feature, a refactor with a stated goal. The better the issue says what "done" looks like, the better the plan and the pull request.

<DocClip name="plan-and-build" caption="An issue whose body starts with quell: gets a plan. With auto-build off, a maintainer replies /build, the progress comment ticks through each step of the run, and quellbot links the pull request that will close the issue." />

## How it flows

```mermaid
sequenceDiagram
  autonumber
  actor You
  participant GH as GitHub
  participant CP as Control plane
  participant R as Runner<br/>(Fly or Docker)
  participant AI as Model

  You->>GH: "fix:" issue or /build
  GH->>CP: webhook
  CP->>CP: verify, dedupe
  CP->>GH: write access?
  CP->>R: planning run
  R->>AI: read code, plan
  AI-->>R: plan
  R-->>CP: plan text
  CP->>GH: post the plan
  opt auto-build off
    CP-->>GH: wait for /build
  end
  CP->>CP: config, budget,<br/>one run per issue
  CP->>GH: progress comment
  CP->>R: build run
  R->>AI: implement, test
  AI-->>R: changed files
  R->>CP: hand the files back
  R-->>CP: machine destroyed
  CP->>GH: stage an unreferenced commit
  CP->>CP: policy gate on its diff
  alt passes
    CP->>GH: move the branch, open PR
  else blocked
    CP->>GH: explain, no branch moved
  end
```

The control plane never runs the model itself. Both the planning run and the build run happen on a runner machine that exists for one run and is destroyed afterwards. See [Architecture](/understand/architecture) for the parts, and [Security model](/understand/security) for what each part can touch.

## Start work

There are exactly two ways to start, and both need someone with **write**, **maintain** or **admin** permission on the repository.

| How | Where | What happens |
| --- | --- | --- |
| **A slug on a new issue** | The issue title starts with a slug, or any line of the body does. The defaults are `quell:`, `build:` and `fix:`. | quellbot plans. Then it builds straight away, or waits for `/build` if auto-build is off. |
| **`/build`** | A comment on any issue that starts with `/build`, optionally followed by guidance. | quellbot plans if there is no plan yet, then builds. It always builds, whatever auto-build says. |

### Slugs

A slug only counts on a **newly opened** issue. Editing an old issue to add `fix:` does nothing, and neither does a label: labels are how maintainers do their own triage, so they never start work.

Matching is case-insensitive. A slug must open the title or open a line of the body (leading spaces are fine), so a sentence like "we should not fix: anything yet" is not a trigger.

```text
fix: the importer crashes on an empty CSV          <- title starts with a slug
```

```md
Steps to reproduce are below.

quell: make the importer accept an empty file      <- a body line starts with one
```

The person who opens the issue is the one whose permission counts. If they only have read access, nothing starts and nothing is posted, and no setting changes that: a run spends your team's model budget and runs an agent on your code, so only someone with write, maintain or admin access can start one. When an outside contributor opens a good issue, a maintainer starts the work by replying `/build`.

### `/build`

Comment `/build` on an issue. The command must open the comment, and must be followed by a space, a new line or nothing, so `/buildings` is just a word. Anything after it is **guidance**:

```md
/build keep the public API unchanged and add a regression test
```

Guidance from someone with write access is the one piece of text quellbot treats as an instruction rather than data (see [Prompt design](/understand/prompts)). If the issue has no plan yet, the guidance shapes the plan. If a plan already exists, the plan is kept and the guidance goes to the build.

### Auto-build

Auto-build is **on** by default: quellbot plans, builds and opens a pull request, and reviewing that pull request is your approval. Turn it off and quellbot stops after posting the plan until someone replies `/build`. Because `/build` is always an explicit act, it builds even when auto-build is off.

```mermaid
flowchart TB
  slug["Slug on a new issue"] --> plan["Plan posted"]
  plan -- "auto-build on" --> build["Build, then pull request"]
  plan -- "auto-build off" --> wait["Wait for /build"]
  wait -- "/build" --> build
  cmd["/build on any issue"] --> plan2["Plan, if there is none"]
  plan2 --> build
  class build accent
```

Set it for your account under **Triggers** in the [console](/use/console), and override it for one repository under **Repositories, Configure**.

## The plan

The planning run clones the repository, reads the code and your `AGENTS.md` (or `CLAUDE.md`), and writes a plan without changing anything. It is posted as a comment on the issue:

<div class="qb-comment">
<div class="qb-comment-head"><b>quellbot</b><span class="qb-comment-bot">bot</span>commented<span class="qb-comment-where">issue #42</span></div>
<div class="qb-comment-body">

<h3>quellbot · plan</h3>

**Understanding** - Importing an empty CSV throws `TypeError: Cannot read properties of undefined (reading 'split')`. `parseHeader` assumes the file has at least one line.

**Approach** - Return an empty result from `importCsv` when the input has no non-blank lines, instead of guarding every caller. This keeps the fix in one place.

**Changes**
- `src/import/csv.ts`: early return in `importCsv` for empty input; `parseHeader` no longer indexes `lines[0]` unchecked.
- `test/import/csv.test.ts`: a test for an empty file and one for a file with only blank lines.

**Verification** - `pnpm test test/import` covers the importer; the two new tests fail before the change and pass after it.

**Risks** - None expected. If an empty file should be an error rather than an empty import, say so before I build.

---
Implementing this now. The pull request will appear on this issue when it is ready.

<sub>quellbot · plan for #42 · model `claude-sonnet-5`. Edit or delete this comment to make quellbot plan again.</sub>

</div>
</div>

When auto-build is off, the footer instead says: Reply **`/build`** to implement this plan. Nothing has been changed yet.

### Steer the plan

- **Build it as is:** reply `/build`.
- **Adjust it:** reply `/build` with guidance, for example `/build skip the new test helper, use the existing fixtures`. The existing plan is kept and your guidance travels with it.
- **Plan again from scratch:** edit the plan comment to remove the plan text, or delete the comment, then reply `/build`. quellbot only reuses a plan that it wrote itself and that still has content.

The newest plan comment on the issue is the one `/build` uses. A plan pasted into a comment by anyone else is ignored, so nobody can put words in quellbot's mouth and have them built.

## The run

The agent doing the work is the real Claude Code CLI or the real Codex CLI, the same tools you use at your desk, run headless in the runner with your credential. It clones the repository with a short-lived, read-only GitHub token that works for this one repository and expires within the hour, follows the plan, runs your tests and reviews its own diff. It cannot push: it hands the changed files back to quellbot, which runs the policy gate on them and only then writes them to the `quellbot/issue-N` branch. What changes compared with your desk is where it runs and what it can see: one repository, no personal setup, and a machine that is destroyed afterwards.

If the repository's `quellbot.yml` names its own commands, the runner uses them:

- [`verify.setupCommands`](/configure/quellbot-yml#verify-setupcommands) run after the clone and before the agent starts, to install dependencies or generate code. They run as the unprivileged runner user, with none of the run's credentials or tokens in their environment, and can reach only the package registries in `SANDBOX_EGRESS_REGISTRIES`. What they create or change is not part of the pull request unless the agent changes it too.
- [`verify.testCommands`](/configure/quellbot-yml#verify-testcommands) are named in the build prompt as the tests to run and make pass, and after the agent finishes the runner runs them again on its change. The pull request lists each one as passed, failed or timed out. A failing command does not stop the pull request; it tells the reviewer.

Both are read from the default branch, fenced in the prompt as repository config rather than instructions, and held to five minutes each within the run's time limit. Each command's exit status is reported, never its output, which stays in the runner's log (the last 8 KB of it).

When the build is accepted, quellbot posts one progress comment and edits it in place as the run moves on, so the issue never fills up with status messages:

<div class="qb-comment">
<div class="qb-comment-head"><b>quellbot</b><span class="qb-comment-bot">bot</span>commented<span class="qb-comment-where">issue #42</span></div>
<div class="qb-comment-body">

<h3>quellbot is working on this</h3>

<ul class="qb-tasks">
<li><input type="checkbox" checked disabled> Queued</li>
<li><input type="checkbox" checked disabled> Preparing workspace</li>
<li><input type="checkbox" disabled> <b>Analyzing the issue</b></li>
<li><input type="checkbox" disabled> Implementing the fix</li>
<li><input type="checkbox" disabled> Running checks</li>
<li><input type="checkbox" disabled> Opening pull request</li>
</ul>

</div>
</div>

Every run ends in exactly one terminal state, and the same comment says which:

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> preparing
  preparing --> running
  running --> policy_check
  policy_check --> publishing
  publishing --> pr_opened
  running --> no_fix
  running --> budget_exceeded
  running --> provider_error
  running --> error
  policy_check --> policy_blocked
  pr_opened --> [*]
  no_fix --> [*]
  policy_blocked --> [*]
  budget_exceeded --> [*]
  provider_error --> [*]
  error --> [*]
```

| Final comment | What it means |
| --- | --- |
| **pull request opened** | The change passed the policy gate and the pull request is linked. |
| **No confident fix found** | The agent made no change it could stand behind. quellbot says what it investigated rather than open a weak pull request. |
| **Blocked by policy** | The change broke a rule in the policy gate. No branch was moved and no pull request was opened. |
| **Budget exceeded** | The run was stopped by a per-run limit. |
| **Model provider error** | The model credential was rejected, or the provider's rate or usage limit was hit. The runner reports which, and the console raises the matching alert. |
| **Errored** | The runner failed, timed out, or the server restarted mid-run. |

## The pull request

The runner hands its changed files back and stops. The control plane writes them as a commit that no branch points at, the [policy gate](#the-policy-gate) checks that commit's diff, and only then does quellbot point a branch named `quellbot/issue-<number>` at it and open the pull request against the base branch:

<div class="qb-comment">
<div class="qb-comment-head"><b>quellbot</b><span class="qb-comment-bot">bot</span>opened a pull request<span class="qb-comment-where">quellbot/issue-42 → main</span></div>
<div class="qb-comment-body">

<h3>fix: the importer crashes on an empty CSV (#42)</h3>

Fixes #42

<h4>Summary</h4>

Fixed issue #42 in a Fly sandbox.

<h4>Approach</h4>

Produced by the Claude agent running in an ephemeral Fly Machine.

<h4>Changes</h4>

- `src/import/csv.ts`
- `test/import/csv.test.ts`

<h4>Verification</h4>

Setup, before the agent started (`verify.setupCommands`):
- `npm ci` -> exit 0 (passed)

The sandbox ran the test commands (`verify.testCommands`) again on this change, and they passed:
- `npm test` -> exit 0 (passed)

<h4>Cost & model</h4>

- Model: `claude-sonnet-5`
- Cost: $0.00
- Base: `8c1f02d9a4e7`

---
_Opened automatically by quellbot. Review before merging._

</div>
</div>

The body starts with `Fixes #42`, so merging the pull request closes the issue. The title is the issue title with a `fix:` prefix unless the title already starts with `fix`, `bug` or `patch`. quellbot does not review its own pull requests automatically; comment `/review` on one if you want a review pass (see [Commands](/use/commands)).

::: info What the agent verified
The **Verification** section above is from a repository that sets [`verify.setupCommands`](/configure/quellbot-yml#verify-setupcommands) and [`verify.testCommands`](/configure/quellbot-yml#verify-testcommands). When a test command fails or times out, the section says the commands did **not** all pass and marks which one. Without `verify.testCommands`, the agent still runs your tests and a self-review inside the runner, but those results stay in the machine, and the section says "No automated checks were run in the sandbox". The commands run on the agent's change, which may touch the tests too, so your CI on the pull request remains the independent check.
:::

## The policy gate

Every change goes through a deterministic check on the control plane before any branch moves or any pull request opens. It is code, not model judgement, and it runs after the agent has finished, so a model that was talked into something by a hostile issue still cannot get it onto a branch.

<DocClip name="policy-gate" caption="The agent edits a workflow file it was told to leave alone. The policy gate blocks the change before any branch moves, and the progress comment says Blocked by policy instead of linking a pull request." />

The check runs on the commit quellbot has already written to GitHub, so a blocked change is not entirely unpublished. A file on a protected path, a symlink and a submodule are never written to GitHub at all, and nor is a change with too many files. The rest of a blocked change already exists as a commit that no branch points at: quellbot never posts its id, but someone with read access who learns it can fetch it until GitHub cleans it up. See [Known limitations](/understand/security#known-limitations).

The gate refuses a change that:

- touches a **protected path**. This list is built in and no configuration can change it: `.github/workflows/**`, `.github/actions/**`, `action.yml`, `action.yaml`, `CODEOWNERS` (at the root, in `.github/` or in `docs/`), `.github/FUNDING.yml`, `.gitmodules` and `.git/**`;
- adds a symlink or a submodule;
- touches a path matched by [`paths.deny`](/configure/quellbot-yml#paths-deny), or, when [`paths.allow`](/configure/quellbot-yml#paths-allow) is set, a path outside it;
- changes more than [`paths.maxChangedFiles`](/configure/quellbot-yml#paths-maxchangedfiles) files (40 at most) or more than [`paths.maxChangedLines`](/configure/quellbot-yml#paths-maxchangedlines) added plus removed lines (3000 at most);
- adds a binary file over 200 KB;
- adds a line that looks like a secret: an Anthropic, OpenAI or GitHub key or token, a private key block, an AWS access key id or a Google API key.

Workflow files are protected twice: the control plane refuses them before it writes anything to GitHub, and the GitHub App does not hold the `workflows` permission, so GitHub itself would refuse the write.

## Configuration

Most of this feature is set in the console, per account with per-repository overrides:

| Setting | Where in the console | Default |
| --- | --- | --- |
| Slug triggers on or off | Triggers, **Slug triggers on new issues** | On |
| The slugs | Triggers (account), or Repositories, Configure, **Opening slugs** (one repository) | `quell:` `build:` `fix:` |
| Auto-build | Triggers (account), or Repositories, Configure, **Auto-build** | On |
| Lane and model | Connections, **Model lane**, or Repositories, Configure | See [Models and effort](/connect/models) |
| Extra environment for runs | Repositories, Configure, **Extra run env** | None |

A repository tunes the rest with [`.github/quellbot.yml`](/configure/quellbot-yml), read from the default branch when the build starts:

```yaml [.github/quellbot.yml]
version: 1
run:
  baseBranch: develop         # open pull requests against this branch
  timeoutMinutes: 20          # stop the runner machine after this long (2 to 30)
  modelTier: opus             # plan and build on the larger Claude model
verify:
  setupCommands: ["npm ci"]   # before the agent starts
  testCommands: ["npm test"]  # the agent runs it, then the runner runs it again
paths:
  allow: ["src/**", "test/**"]
  deny: ["src/generated/**", "migrations/**"]
  maxChangedFiles: 15
  maxChangedLines: 800
```

[`run.modelTier`](/configure/quellbot-yml#run-modeltier) wins over the model chosen in the console for this repository's plans and builds on the Claude lane, the same rule as every setting the file and the console share (see [The file and the console](/configure/quellbot-yml#the-file-and-the-console)). Leave it out to use the console's model. The Codex lane ignores it.

The slugs and auto-build are set in the console only. [`verify.setupCommands`](/configure/quellbot-yml#verify-setupcommands) and [`verify.testCommands`](/configure/quellbot-yml#verify-testcommands) are set in the file only; see [The run](#the-run) for how the runner uses them. Leave them out and the agent finds and runs your project's tests itself.

## Limits and costs

- **One run per issue at a time.** A second trigger while a run is going gets a reply saying so and starts nothing.
- **Time.** A build runner is stopped after [`run.timeoutMinutes`](/configure/quellbot-yml#run-timeoutminutes) (15 by default, 30 at most); the setup commands count toward it, and with test commands set the agent stops four minutes early so the runner has time to run them again. A planning run gets about five minutes on the Claude lane; on the Codex lane it depends on the reasoning effort (see [Models and effort](/connect/models)).
- **Spend.** A build is refused when the account has reached its monthly cap, with a comment on the issue. Only metered credentials (an Anthropic or OpenAI API key) count toward the cap; a Claude or ChatGPT subscription is a flat cost. Reviews, CI triage and replies share the same cap. See [Budgets and alerts](/use/budgets).
- **Size.** The policy gate limits above apply to every change.

## What it will never do

- Merge a pull request.
- Push to your default branch. Changes only ever go to a `quellbot/` branch, and reach your code through a pull request a human merges.
- Edit workflow files or anything else on the protected list.
- Run the model on the control plane. With no runner, nothing runs.
- Start work because of a label, an edited issue, or a comment from someone without write access.

::: check
1. Open an issue titled `fix: <something small>` as a user with write access.
2. Within a minute or two a **quellbot · plan** comment appears on the issue.
3. With auto-build on, a progress comment follows and ends with **pull request opened** and a link. With auto-build off, reply `/build` and watch the same thing happen.
4. The run shows up in the console under **Runs**, and its pull request under **Waiting on your review**.
:::

::: trouble
**Nothing happens at all.** Check, in order: the GitHub App is installed on the repository; the issue was newly opened with a slug at the very start of the title or of a body line; you have write access (a read-only author is ignored silently); slug triggers are on under **Triggers**; the repository is enabled under **Repositories**. The server log shows `[build] ... lacks write access; nothing started` or `[build] ... is disabled; skipping` when one of these is the cause.

**"There is no Fly.io runner for this repository."** No runner resolved for this repository. Connect one under **Connections, Fly.io**, or set `FLY_API_TOKEN`, `FLY_SANDBOX_APP` and `SANDBOX_IMAGE_DIGEST` on the server, then comment `/build`.

**"There is no model credential available for this run."** Connect a Claude or Codex credential under **Connections**, then comment `/build`.

**"I could not produce a plan for this issue."** The planning run returned nothing. It is almost always the runner or the credential: test both from **Connections**, and check that `PUBLIC_URL` is an `https://` address the runner machine can reach, since the machine fetches its task from it. Then comment `/build`.

**"This repository is set to the Codex lane, but no Codex (OpenAI) account is connected."** Connect Codex under **Connections, Codex**, or set the repository back to the Claude lane. If it says OpenAI **rejected** the ChatGPT connection, run `npx quellbot-connect codex` again with a fresh code from the console.

**The plan is posted but no build starts.** If the plan footer says "Reply `/build`", auto-build is off: reply `/build`. Otherwise quellbot comments on the issue to say why it did not build: the issue was closed (or is a pull request), the person who triggered it does not have write access, there is no working model credential, or the monthly cap was reached. Fix what the comment names, then comment `/build`. The server log line `trigger verdict:` says the same thing.

**"Your `.github/quellbot.yml` is invalid, so I did not start a run."** The file on the default branch failed validation, or is not valid YAML. The comment names the first problem and where it is; nothing was planned or built. Fix the file against the [reference](/configure/quellbot-yml) on the default branch, then comment `/build`.

**"I am already working on this issue, so I did not start a second run."** A run for this issue is still going. Wait for its progress comment to finish, or follow it in the console under **Runs**.

**The run ends in "Blocked by policy".** The change touched a protected or denied path, was too large, or added something that looks like a secret. The comment says how many rules fired; open the run in the console to see each rule and the path it fired on. Narrow the issue, or adjust `paths` in `quellbot.yml` if the rule is yours to change. Protected paths cannot be unlocked.

**The run ends in "Errored" with "The agent crashed before producing a result."** The runner machine failed or ran past `run.timeoutMinutes`. Split the issue into smaller pieces, or raise the timeout (30 minutes at most), then comment `/build`.

**The run ends in "Errored" with "interrupted by a restart/deploy".** The server restarted while the run was going. Comment `/build` to start it again.

**The run ends in "Model provider error" or "Errored" soon after it starts.** Either the credential is no longer valid (reconnect it under **Connections**) or the provider's rate or usage limit was hit (wait for it to reset, then `/build`). Runners do not yet say which, so check the provider's usage page too.

**The run ends in "No confident fix found" with "The sandbox produced no changes."** The agent finished without committing anything. Read the plan's **Risks** line: the issue may be ambiguous. Add detail to the issue, then `/build` with guidance.
:::
