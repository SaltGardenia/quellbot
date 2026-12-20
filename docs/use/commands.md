# Commands

You drive quellbot from GitHub comments. There are three slash commands and one mention: `/build` on issues, and `/review`, `/explain` and `@quellbot` on pull requests. This page lists each one, where it works, who may use it and what happens.

Everything else quellbot does starts on its own: planning from a slug on a new issue, reviewing pull requests, triaging failed CI, labelling issues and drafting release notes.

## At a glance

| Command | Where | Who may use it | What it does |
| --- | --- | --- | --- |
| [`/build`](#build) | An issue | Write, maintain or admin permission | Plans the issue if it has no plan, then builds it and opens a pull request |
| [`/review`](#review) | A pull request | Write, maintain or admin permission (or anyone, with `review.allowAnyCommenter`) | Reviews the pull request now and updates the summary |
| [`/explain`](#explain) | A pull request | Write, maintain or admin permission (or anyone, with `review.allowAnyCommenter`) | Posts a walkthrough of the pull request for a reviewer seeing it cold |
| [`@quellbot ...`](#mention) | A pull request, or a thread on one of its review comments | Write, maintain or admin permission (or anyone, with `review.allowAnyCommenter`) | Answers the comment in the same place |

Comments from bot accounts are ignored, so bots cannot drive quellbot or loop with it.

## How a command is handled

```mermaid
sequenceDiagram
  autonumber
  actor You
  participant GH as GitHub
  participant CP as Control plane
  participant R as Runner<br/>(Fly or Docker)
  participant AI as Model

  You->>GH: "/review" on a PR
  GH->>CP: webhook
  CP->>CP: verify, dedupe
  CP->>CP: read the first word
  CP->>R: matching task
  R->>AI: model call
  AI-->>R: result
  R-->>CP: result
  CP->>GH: post the result
```

Only the start of a comment counts. A command in the middle of a sentence is just text, which is what you want when you are writing *about* quellbot.

```mermaid
flowchart TB
  c["New comment, not from a bot"] --> i{"Issue or pull request?"}
  i -- issue --> b["Starts with /build, commenter has write access:<br/>plan, then build"]
  i -- "pull request" --> w{"First word"}
  w -- "/review" --> r["Review now"]
  w -- "/explain" --> e["Walkthrough"]
  w -- "else, mentions @quellbot" --> m["Reply"]
  class b accent
  class r accent
  class e accent
  class m accent
```

## `/build` {#build}

**Where:** a comment on an **issue** (not a pull request).
**Who:** someone with write, maintain or admin permission on the repository. A `/build` from anyone else starts nothing and gets no reply.
**Form:** the comment starts with `/build` (in lower case), followed by nothing, a space or a new line. Anything after it is guidance.

```md
/build
```

```md
/build keep the public API unchanged and add a regression test
```

What happens:

- **No plan on the issue yet:** quellbot plans, using your guidance, posts the plan and builds it straight away.
- **A plan is already there** (for example because auto-build is off and quellbot is waiting): it builds that plan. Your guidance goes to the build along with it.
- **A run for the issue is already going:** quellbot replies that it is already working on it and starts nothing.

`/build` always builds, even when auto-build is off, because it is an explicit act by a maintainer. Guidance from `/build` is the one piece of text quellbot treats as an instruction rather than data, and only because the permission check passed first. The full flow is in [Plan and build](/use/plan-and-build).

## `/review` {#review}

**Where:** a comment in the conversation of a **pull request**.
**Who:** someone with write, maintain or admin permission, or anyone who can comment if the repository sets [`review.allowAnyCommenter`](/configure/quellbot-yml#review-allowanycommenter). From anyone else it starts nothing and gets no reply.
**Form:** the first word of the comment is `/review`, in any case. The rest of the comment is ignored.

quellbot reviews the whole pull request right away, as it does after a push: it resolves its own threads that are now addressed, skips findings an open thread already covers, updates the summary comment in place and posts a short re-review comment listing what was fixed, what is still open and what is new. See [PR review](/use/pr-review).

Use it when:

- a review failed earlier ("The review run ended without an answer") and you have [fixed the cause](/help/troubleshooting#a-review-failed);
- you changed `review.instructions` or `review.profile` and want a pass with the new settings;
- you want a review of one of quellbot's own pull requests, or of a draft, which are not reviewed automatically.

## `/explain` {#explain}

**Where:** a comment in the conversation of a **pull request**.
**Who:** someone with write, maintain or admin permission, or anyone who can comment if the repository sets [`review.allowAnyCommenter`](/configure/quellbot-yml#review-allowanycommenter). From anyone else it starts nothing and gets no reply.
**Form:** the first word of the comment is `/explain`, in any case. The rest is ignored.

quellbot answers as a [reply](/use/replies), with a fixed question: explain this pull request for a reviewer seeing it cold, covering what it changes and why, the riskiest part of the diff, and what to look at first.

<div class="qb-comment">
<div class="qb-comment-head"><b>quellbot</b><span class="qb-comment-bot">bot</span>commented<span class="qb-comment-where">PR #57</span></div>
<div class="qb-comment-body">

**What it changes.** `importCsv` now drops blank lines before parsing and returns an empty result for a file with no rows, instead of throwing. Two tests cover the empty and blank-only cases.

**Why.** Issue #42: the nightly import crashed on an empty export from the billing system.

**Riskiest part.** The early return in `src/import/csv.ts` changes behaviour for every caller: anything that relied on the error to detect an empty upload now gets `[]`. `src/jobs/nightly.ts` is fine with that; `src/api/upload.ts` already checks the size first.

**Look at first.** Lines 12 to 20 of `src/import/csv.ts`, then the new test on line 44.

<sub>quellbot · advisory · model `claude-sonnet-5`.</sub>

</div>
</div>

## `@quellbot` {#mention}

**Where:** a comment in the conversation of a **pull request**, or a reply in the thread of an inline review comment.
**Who:** someone with write, maintain or admin permission, or anyone who can comment if the repository sets [`review.allowAnyCommenter`](/configure/quellbot-yml#review-allowanycommenter). From anyone else it starts nothing and gets no reply.
**Form:** the bot's handle anywhere in the comment, as a whole word. It is `@quellbot` unless your GitHub App has another slug, or the server sets `BOT_HANDLE`.

quellbot reads the pull request, its diff and the thread, and answers the comment in the same place. It cannot act on requests in a reply: no commits, approvals or merges. See [Replies](/use/replies).

## Commands that no longer exist

- **`/fix`** and the **`fix-me` label** were retired. A label fires on something maintainers do for their own triage, so it started runs nobody asked for. Use a slug on a new issue, or `/build`.
- **`/plan`** does not exist. To get a plan without a build, turn auto-build off: quellbot then posts the plan for a slug-triggered issue and waits for `/build`.

## Configuration

- `/build` depends on a model credential and a runner being connected, and the repository being enabled under **Repositories** in the [console](/use/console).
- `/review`, `/explain` and mentions only work while **Pull request review** is on under **Triggers**. Turning review off turns all three off.
- The bot handle for mentions comes from the server's `GITHUB_APP_SLUG`, or `BOT_HANDLE` when set (see the [environment reference](/configure/environment)).
- No `quellbot.yml` key changes how commands are parsed. `/review` uses the repository's [`review`](/configure/quellbot-yml#review) settings, and `/build` its [`run`](/configure/quellbot-yml#run) and [`paths`](/configure/quellbot-yml#paths) settings.

## Limits and costs

Each command is at least one model call on your credential, and counts toward the monthly spend. When a metered account is over its monthly cap, `/build` replies with the cap and starts nothing, a mention or `/explain` gets a short note about the cap, and `/review` is skipped without a comment. See [Budgets and alerts](/use/budgets).

::: check
1. On an issue, as a maintainer, comment `/build`. A plan comment appears, then a progress comment that ends with a pull request.
2. On that pull request, comment `/explain`. A walkthrough reply appears.
3. Comment `/review`. A **quellbot re-review** comment appears and the summary updates.
:::

::: trouble
**`/build` does nothing.** It only works on issues, from someone with write access, at the very start of the comment and in lower case. `/Build` and `please /build` are ignored. On a pull request, `/build` is ignored too: comment it on the issue instead. If all of that is right, see the troubleshooting in [Plan and build](/use/plan-and-build).

**`/review` or `/explain` does nothing.** They only work on pull requests, as the first word of the comment, while **Pull request review** is on under **Triggers**, in an enabled repository. The GitHub App must subscribe to **Issue comment** events.

**A mention gets no answer.** Check the handle: it must match your App's slug (or `BOT_HANDLE`) exactly. More in [Replies](/use/replies).

**Someone without write access commented `/build` and nothing happened.** That is by design: only someone with write, maintain or admin access can start a run, because a run spends the team's model budget. Ask a maintainer to comment `/build`.
:::
