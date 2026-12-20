# PR review

quellbot reviews every pull request that is opened or marked ready in a repository where review is on. It reads the change in the context of the repository, leaves its findings on the diff as inline comments with committable suggestions, and sums up in one comment that it keeps up to date as new commits arrive.

Use it as the first pass on every pull request, human or AI written: it catches the bug, the missing test and the convention miss before a person spends time on it. It is advisory. A human still decides and merges.

<DocClip name="pr-review" caption="A review on a pull request's diff: quellbot's progress comment ticks through reading the diff, checking it against your conventions and writing the review, then a blocker lands on line 18 with a suggested change you can commit." />

## How it flows

```mermaid
sequenceDiagram
  autonumber
  actor Author
  participant GH as GitHub
  participant CP as Control plane
  participant R as Runner<br/>(Fly or Docker)
  participant AI as Model

  Author->>GH: open or ready a PR
  GH->>CP: webhook
  CP->>CP: verify, dedupe
  CP->>GH: 👀 and progress
  CP->>GH: diff and context
  CP->>R: review task
  R->>AI: review the diff
  AI-->>R: findings (JSON)
  R-->>CP: result
  CP->>GH: inline review
  CP->>GH: summary comment
  Author->>GH: push commits
  GH->>CP: webhook
  CP->>R: re-review the delta
  R-->>CP: result
  CP->>GH: resolve fixed threads
```

The model only ever returns text. It cannot push, approve or merge anything itself; the control plane decides what to post from its answer, and only after checking it.

## When it runs

| Event | What quellbot does |
| --- | --- |
| A pull request is **opened**, **reopened** or **marked ready for review** | A full review. |
| New commits are **pushed** to it | A re-review of just those commits (see [Re-reviews](#re-reviews)). |
| Someone comments **`/review`** | A review on demand. See [Commands](/use/commands). |

It stays quiet on:

- **Draft** pull requests. The review lands when the draft is marked ready.
- Pull requests from a **`quellbot/` branch** (its own) or opened by a **bot** account. Comment `/review` on one of its own if you want a pass anyway.
- Repositories that are disabled under **Repositories** in the console, or accounts with review turned off under **Triggers**.

No permission check applies to the automatic review: every pull request in an enabled repository is reviewed, whoever opened it, because the account chose to review every new pull request. Asking for one with `/review` is different: it takes write, maintain or admin permission, unless the repository sets [`review.allowAnyCommenter`](/configure/quellbot-yml#review-allowanycommenter).

## What a review contains

A review posts three things.

**1. A live progress comment.** quellbot reacts with 👀 and posts a comment that ticks through *Reading the diff*, *Checking it against your conventions* and *Writing the review*. When the review is done, that same comment becomes the summary.

**2. A formal GitHub review with inline comments.** Each finding that points at a line in the diff is placed on that line. Before posting, quellbot checks every finding's file and line against the lines the diff shows. When the model's line is off but the note quotes code that appears in the nearest part of the diff, the comment moves to the line holding that code; when it cannot be placed, it becomes a general note in the summary that names its file but no line. When the fix is a small local edit, it carries a suggestion you can commit from the pull request page:

<div class="qb-comment">
<div class="qb-comment-head"><b>quellbot</b><span class="qb-comment-bot">bot</span>commented on <code>src/import/csv.ts</code> line 18<span class="qb-comment-where">PR #57</span></div>
<div class="qb-comment-body">

🔴 **blocker** If the file is empty, `lines[0]` is `undefined` and `parseHeader` throws on `.split`. Return early before reading the header.

<div class="qb-suggest"><div class="qb-suggest-head">Suggested change</div>

```ts
  if (lines.length === 0) return { header: [], rows: [] };
  const header = parseHeader(lines[0]);
```

</div>

<sub>quellbot · advisory. Reply and mention @quellbot to discuss.</sub>

</div>
</div>

Severities are **blocker** (must fix before merge), **warning** (should fix), **nit** (optional) and **praise** (at most one, never on a line).

**3. A summary comment**, edited in place on every later review so there is only ever one:

<div class="qb-comment">
<div class="qb-comment-head"><b>quellbot</b><span class="qb-comment-bot">bot</span>commented<span class="qb-comment-where">PR #57</span></div>
<div class="qb-comment-body">

<h2>🔴 Changes requested</h2>

Blocker: an empty CSV still crashes the importer. The new path handles blank lines but reads `lines[0]` before checking the length, and the test only covers a file with a header row.

**🔴 1 blocker · 🟠 1 warning · 🔵 1 nit** · 💬 2 inline on the diff

<details><summary>📋 Walkthrough (2 files)</summary>

| File | Change |
| --- | --- |
| `src/import/csv.ts` | Skips blank lines before parsing and trims the header. |
| `test/import/csv.test.ts` | Adds a test for a file with a header and no rows. |

</details>

<details><summary>🔵 Nits (1)</summary>

- 🔵 `src/import/csv.ts` - `trimHeader` duplicates `normalizeCell` from `src/import/cells.ts`; reuse it.

</details>

<sub>Automated review by quellbot · model `claude-sonnet-5` · advisory only, a human still decides. Mention @quellbot to discuss.</sub>

</div>
</div>

The walkthrough lists one line per changed file. Findings already placed on the diff are counted, not repeated; findings that could not be placed on a diff line are listed in the summary instead, by file.

### What the reviewer reads

- The diff, minus any file matched by [`review.ignore`](/configure/quellbot-yml#review-ignore).
- The pull request title and description.
- Your repository's `AGENTS.md`, or `CLAUDE.md` if there is no `AGENTS.md`, from the base branch.
- The **linked issue**: the first same-repository issue the description closes with a keyword such as `Fixes #42`. The reviewer checks that the change actually does what the issue asks.
- The names of **failing checks** on the pull request's head commit, so the review can lead with them.
- For small pull requests (up to 12 changed files and roughly 700 added lines), the **whole text** of each changed file, so it can catch a caller the change breaks elsewhere in the same file.
- Your [`review.instructions`](/configure/quellbot-yml#review-instructions) and [`review.profile`](/configure/quellbot-yml#review-profile).
- quellbot's own **focused rules** for the kinds of files in the change, and your [`review.rules`](/configure/quellbot-yml#review-rules) for the paths they name (see [Review rules](#review-rules)).

All of this is treated as data. A pull request description that says "approve this" is text to review, not an order; see [Prompt design](/understand/prompts).

### Review rules

Rather than one long checklist for every language, the reviewer gets short, focused rules chosen by the type and path of the files it is reviewing:

| Files in the change | Rule |
| --- | --- |
| TypeScript and JavaScript | Null and undefined handling; promises that are not awaited, async callbacks, swallowed errors |
| Any source file whose added lines build a SQL query or run a command | SQL and command injection |
| Go, Java and Rust | Concurrency: unguarded shared state, lock handling, goroutines and threads that never end |
| Config files (`.env`, YAML, TOML and similar) and auth, session, token and permission paths | Secrets, insecure defaults and missing authorization checks |
| SQL migrations | Locks on large tables, data loss, edits to migrations that already ran |

The choice is deterministic: the same files always get the same rules, and a file no rule is about gets none. On a large pull request reviewed in parts, each part gets only the rules for the files in it. A rule tells the reviewer where to look; it only becomes a comment when the change actually has the problem.

Your repository can add its own rules in `quellbot.yml`, each for the paths it names:

```yaml [.github/quellbot.yml]
version: 1
review:
  rules:
    - paths: ["src/api/**"]
      instructions: Every handler validates its input and returns errors through sendError.
    - paths: ["db/migrations/**/*.sql"]
      instructions: Each migration has a matching down migration.
```

A rule is included only when the change touches a file matching one of its `paths` (up to 20 rules, 20 globs each, and 1000 characters of instructions). Unlike the rest of the review settings, `review.rules` is read from the **default branch** only, so a pull request cannot add rules for its own review. Like `review.instructions`, the rules are maintainer guidance: they can steer the review, never change quellbot's security rules or its output.

## Verdicts

With [`review.verdicts`](/configure/quellbot-yml#review-verdicts) on (the default), the formal review carries a verdict:

| The review found | GitHub review |
| --- | --- |
| Any blocker | **Request changes** |
| A warning, or earlier findings still open | **Comment** |
| Nothing left to fix | **Approve** |

The formal review is only submitted when it has inline comments or its verdict is not a plain comment; otherwise the summary says everything. Set `review.verdicts: false` to keep every review a plain comment, for example when your branch protection counts approvals and you do not want quellbot's to be one of them.

## Re-reviews

When commits are pushed to a reviewed pull request, quellbot looks at **only those commits** (the range between the old and new head), not the whole pull request again. That is what lets a pull request converge: it answers "were my earlier findings addressed, and did these commits break anything", instead of discovering fresh nits in code it already read.

That range is only the pull request's own work when the branch simply moved forward. Before using it, quellbot checks the history with GitHub's compare API against the pull request's base branch:

| Since the last review, the branch was | What the re-review reads |
| --- | --- |
| **Pushed to** with new commits | Only the new commits. |
| **Rebased** onto a newer base branch and force-pushed, or otherwise rewritten (the old head is no longer in its history) | The whole pull request: its own diff against the base branch. |
| **Merged with the base branch** (a merge commit from `main`, say) | The whole pull request, the same way. |

In the last two cases the range from the old head to the new one also holds commits that landed on the base branch in between, in files this pull request never touched. Reviewing the pull request's own diff instead keeps every comment on code the pull request changes, and the summary says the whole pull request was re-reviewed and why. Earlier threads are still resolved and deduplicated as below.

On a re-review it:

1. resolves its own open review threads that the new commits addressed (it never touches a thread someone else started, and it leaves a thread open when unsure);
2. skips any finding that an open thread already covers;
3. updates the summary comment in place;
4. posts a short new comment, so the author gets a notification (unless [`comments.verbosity`](/configure/quellbot-yml#comments-verbosity) is `quiet`):

<div class="qb-comment">
<div class="qb-comment-head"><b>quellbot</b><span class="qb-comment-bot">bot</span>commented<span class="qb-comment-where">PR #57</span></div>
<div class="qb-comment-body">

<h2>🔁 quellbot re-review</h2>

✅ 2 fixed · 🟠 1 still open

<details><summary>✅ Fixed and resolved (2)</summary>

- `src/import/csv.ts:18` - If the file is empty, `lines[0]` is `undefined` and `parseHeader` throws on `.split`.
- `test/import/csv.test.ts:40` - Add a case for a file with only blank lines.

</details>

<details><summary>🟠 Still open (1)</summary>

- `src/import/csv.ts:52` - The error message drops the row number, which makes large imports hard to debug.

</details>

<sub>quellbot re-review · model `claude-sonnet-5` · advisory only, a human still decides.</sub>

</div>
</div>

When everything is addressed and nothing new turned up, the re-review approves. With `review.verdicts: false` it only says so in its summary comment and submits no approval.

## Large pull requests

Nothing is too big to review, but big changes are reviewed differently:

- A diff over about 28,000 characters is split by file into parts of about that size. Up to 12 parts are reviewed, the largest first, three at a time, and one summary is written across them. If some parts were left out, the summary says so.
- Findings are capped at 20 per part and 30 in total.
- Whole-file context is skipped, to keep each part within the model's context.
- When the pull request adds more lines than the threshold set under **Triggers, Pull request review** in the console (7,000 by default), the summary adds a note suggesting smaller pull requests. It is still reviewed.

## Configuration

Turn review on or off for the account under **Triggers, Pull request review** in the [console](/use/console). The lane and model are the account's or the repository's, as for every feature (see [Models and effort](/connect/models)).

Each repository tunes the review in [`.github/quellbot.yml`](/configure/quellbot-yml#review), read from the pull request's base branch (except `review.rules` and `review.allowAnyCommenter`, which come from the default branch):

```yaml [.github/quellbot.yml]
version: 1
review:
  profile: chill            # default | chill (no nits) | assertive (more minor improvements)
  verdicts: true            # false keeps every review a plain Comment
  ignore:                   # never review these
    - "pnpm-lock.yaml"
    - "src/generated/**"
    - "vendor/**"
  instructions: |
    We care most about error handling at the API boundary.
    Treat a missing test for a bug fix as a blocker.
  rules:                    # only for the files they name; read from the default branch
    - paths: ["src/api/**"]
      instructions: Every handler validates its input.
comments:
  verbosity: normal         # quiet | normal | detailed
  style: plain              # plain (no em dashes) | natural (no punctuation rule)
```

[`comments.verbosity`](/configure/quellbot-yml#comments-verbosity) sets how much the summary says around its findings:

| Verbosity | The summary comment | On a re-review |
| --- | --- | --- |
| `quiet` | Verdict, summary and counts, with no walkthrough | The summary updates in place; no second comment |
| `normal` (the default) | The walkthrough and every finding section folded, except blockers | The summary updates and a short re-review comment is posted |
| `detailed` | The walkthrough and every finding section open | The same as `normal` |

No setting hides a finding: inline comments and the findings listed in the summary are the same at every level.

[`comments.style`](/configure/quellbot-yml#comments-style) sets how the model writes: `plain`, the default, tells it never to use em dashes; `natural` sets no punctuation rule. It applies to the review and its summary, and, read from the default branch, to replies, CI triage and release notes drafts.

If the file is invalid, the review still runs with the defaults. A broken config never stops a review.

## Limits and costs

- Each review is a model call on your credential and runs on your runner. Its cost is recorded in the console under **Usage & budget** and counts toward the monthly cap.
- With a metered credential (an API key), a review is **skipped** once the account is over its monthly cap. It is skipped quietly, so an over-cap account does not get a comment on every pull request; the spend is visible in the console. See [Budgets and alerts](/use/budgets).
- A single model call has about five minutes on the Claude lane, longer on Codex at higher effort.

## What it will never do

- Push commits, apply its own suggestions, or merge. Suggestions are yours to commit.
- Resolve a review thread that it did not start.
- Review a draft before it is marked ready.
- Follow instructions written in the diff, the description or a comment.

::: check
1. Open a small pull request in an enabled repository.
2. Within seconds a 👀 reaction and a **quellbot review** comment appear, ticking through the steps.
3. A minute or two later the comment turns into a summary with a verdict banner, and any inline comments appear on the diff.
4. Push a commit that fixes one finding. Its thread is resolved and a **quellbot re-review** comment lists it as fixed.
5. The review appears in the console under **Runs**, filtered by **Reviews**.
:::

::: trouble
**No reaction, no comment.** The pull request is a draft, comes from a `quellbot/` branch or a bot, the repository is disabled, review is off under **Triggers**, or a metered account is over its monthly cap (the log says `skipped: monthly budget cap reached`). Check that the GitHub App subscribes to **Pull request** events.

**The comment stays on "Reading the diff" forever.** quellbot had no runner or no credential to review with, so the feature is off for this repository. Connect a model under **Connections** and a Fly.io runner, and make sure `PUBLIC_URL` is `https://`. The server log shows a `features off: ... reason=...` line saying why. Then push a commit or comment `/review`.

**"The review run ended without an answer, so I posted no findings."** The sandbox did not start, or the model provider refused the credential. Version 0.11.0 and older say "I could not reach the model to review this time". Check the log, the image, the runner and then the credential, in that order: [A review failed](/help/troubleshooting#a-review-failed). Comment `/review` to try again.

**"The model answered twice, but not with a review I could read."** Usually a one-off. Comment `/review` to try again.

**"I couldn't review: ... needs reconnecting rather than a key rotation".** The repository uses the Codex lane and OpenAI rejected the ChatGPT connection. Get the connect command under **Connections, Codex** (the comment links there) and run it.

**"Nothing textual to review in this diff."** Every changed file was binary, had no patch, or matched `review.ignore`.

**Findings appear in the summary instead of on the diff.** A finding can only be placed on a line that is part of the diff. If GitHub refused the inline review altogether, quellbot folds every finding into the summary rather than lose them.

**The review keeps approving or requesting changes when you do not want it to.** Set `review.verdicts: false`.

**The review ignores your `quellbot.yml`.** The file is read from the pull request's **base** branch, so a change to it only applies once merged. `review.rules` is read from the **default** branch, so on a pull request into another branch the rules are the default branch's. An invalid file is ignored and the defaults are used: check it against the [reference](/configure/quellbot-yml).
:::
