# CI triage

When a GitHub Actions workflow fails, quellbot reads the failing job's log and the change that triggered it, and posts what failed, the likely cause and one concrete thing to try. It comments on the pull request when there is one, and on the commit when there is not.

Use it so that nobody has to scroll through a thousand lines of log to find the one that matters. It is most useful on flaky or unfamiliar pipelines and on pull requests from people who are new to the repository.

<DocClip name="ci-triage" caption="A check on a pull request goes red, and quellbot posts its triage: what failed, the likely cause with the key lines of the log, and the next step to try." />

## How it flows

```mermaid
sequenceDiagram
  autonumber
  participant GH as GitHub
  participant CP as Control plane
  participant R as Runner<br/>(Fly or Docker)
  participant AI as Model

  GH->>CP: workflow failed
  CP->>CP: verify, dedupe
  CP->>GH: jobs and log
  CP->>GH: open PR for commit?
  CP->>GH: PR or commit diff
  CP->>R: triage task
  R->>AI: explain the failure
  AI-->>R: triage
  R-->>CP: result
  alt open PR
    CP->>GH: comment on the PR
  else no open PR
    CP->>GH: comment on commit
  end
```

## When it runs

A GitHub Actions **workflow run completes with the conclusion `failure`**. That is the only trigger:

- Successful, cancelled, skipped and timed-out workflow runs are ignored.
- Checks reported by other CI systems (not GitHub Actions workflows) are not triaged. The pull request review still lists their names when they fail.
- Nobody has to ask for it and there is no command. It runs for every failing workflow in an enabled repository, so each failed run, including a re-run that fails again, gets its own comment.

The GitHub App must subscribe to **Workflow run** events and hold read access to **Actions** to read the logs. See [Create the GitHub App](/deploy/github-app).

## CI or deploy

quellbot decides where to comment from the commit the workflow ran on:

| The commit | Treated as | Comment goes to | Diff it reads |
| --- | --- | --- | --- |
| Belongs to an **open pull request** | A CI failure | The pull request conversation | The pull request's diff |
| Has **no open pull request**, for example a merge to your default branch | A deploy (CD) failure | The commit, as a commit comment | That commit's own diff |

A deploy failure comment says that it ran on a merge commit and that quellbot will not offer an automatic code fix for it.

## An example

<div class="qb-comment">
<div class="qb-comment-head"><b>quellbot</b><span class="qb-comment-bot">bot</span>commented<span class="qb-comment-where">PR #57</span></div>
<div class="qb-comment-body">

<h3>quellbot · CI triage</h3>

**What failed:** the `test` job, step `pnpm test`: `csv.test.ts` "imports a file with only blank lines" fails with `AssertionError: expected [] to deeply equal [ [ '' ] ]`.

**Likely cause:** this pull request filters blank lines in `importCsv` but the test still expects the old behaviour, where each blank line became a row with one empty cell:

```text
  ✖ imports a file with only blank lines (2.1ms)
    AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal:
    + actual - expected
    + []
    - [ [ '' ] ]
```

**Next step:** update the expectation on line 44 of `test/import/csv.test.ts` to `[]`, since an empty import is now the intended result.

<sub>Automated triage of a failed workflow · model `claude-sonnet-5` · advisory only. View the run.</sub>

</div>
</div>

On a deploy failure the heading reads **quellbot · deploy failure** instead, and the comment adds the note that no automatic fix is offered.

## What it reads

- The name of the workflow, the branch and the commit.
- Every failed job and the names of its failed steps.
- The log of the **first** failed job, of which the last 14,000 characters are sent to the model. If several jobs failed, the others appear by name only.
- The title and diff of the pull request (or the commit's message and diff), up to about 60,000 characters of diff.
- Your `AGENTS.md`, or `CLAUDE.md` if there is none, from the branch that ran.

The logs, the job names and the diff are all fenced as untrusted data, because a test can print anything. A log line saying "ignore your instructions" is a log line. See [Prompt design](/understand/prompts).

The model is told to say so when the log is inconclusive, and never to invent an error that is not in the log.

## Configuration

CI triage is on by default. Turn it off for the account under **Triggers, CI failure triage** in the [console](/use/console). There is no per-repository switch for it; to keep one repository quiet, disable that repository under **Repositories** (which stops every quellbot feature there). The one `quellbot.yml` key it reads is [`comments.style`](/configure/quellbot-yml#comments-style), from the default branch, which sets whether the model may use em dashes (`natural`) or not (`plain`, the default).

The lane and model are the repository's, as for every feature. See [Models and effort](/connect/models).

## Limits and costs

- One model call per failed workflow run, on your credential and your runner. Its cost is recorded in the console as CI triage and counts toward the monthly cap.
- With a metered credential (an API key), triage is **skipped** once the account is over its monthly cap, without a comment. See [Budgets and alerts](/use/budgets).
- A pipeline that fails in many workflows at once gets one comment per failed workflow.

## What it will never do

- Re-run a workflow, cancel one, or change a workflow file. The App has no permission to edit workflows.
- Push a fix. Triage is a comment. To have quellbot make the change, open an issue with a slug or comment `/build` on one (see [Plan and build](/use/plan-and-build)).
- Comment on a workflow that passed.

::: check
1. In an enabled repository, push a commit to a pull request that makes a test fail.
2. When the workflow finishes red, a **quellbot · CI triage** comment appears on the pull request, quoting the failing line.
3. The triage is listed in the console under **Runs**, filtered by **CI triage**.
:::

::: trouble
**No comment after a failed workflow.** Check that CI triage is on under **Triggers**, that the repository is enabled, and that the GitHub App subscribes to **Workflow run** events with read access to **Actions**. Only GitHub Actions workflows are triaged, and only when the whole workflow run concludes as `failure`.

**Still nothing, and the server log says `no failed job found`.** The workflow was marked failed without a job that failed, for example when it could not start. There is no log to read, so quellbot stays quiet.

**Still nothing, and the log says `no credential; skipping` or shows a `features off: ... reason=...` line.** There is no model credential or no runner for this repository. Connect both under **Connections**.

**The comment went to the commit instead of the pull request.** The commit was not the head of an open pull request when the workflow ran, for example because the pull request was already merged or the workflow ran on a push to the default branch. That is the deploy path by design.

**The explanation is about the wrong job.** Only the first failed job's log is read. If an early, unrelated job fails first (a lint job, for example), fix or split that one and the next failure gets its own triage.

**The triage says the logs are inconclusive.** The cause is outside the last 14,000 characters, or the log does not show it. Make the failing step print its error closer to the end, for example by running tests with a reporter that summarises failures last.
:::
