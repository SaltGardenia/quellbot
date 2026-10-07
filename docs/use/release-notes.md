# Release notes

When you publish a GitHub release, quellbot drafts release notes from the commits since the previous release, grouped into sections and crediting their authors, and posts the draft as a comment on the release's commit. It never edits the release itself: you copy what you want.

Use it to go from "we tagged it" to a readable changelog in seconds, especially when commit messages are good but nobody wants to write the prose.

## How it flows

```mermaid
sequenceDiagram
  autonumber
  actor You
  participant GH as GitHub
  participant CP as Control plane
  participant R as Runner<br/>(Fly or Docker)
  participant AI as Model

  You->>GH: publish a release
  GH->>CP: webhook
  CP->>CP: verify, dedupe
  CP->>GH: previous release
  CP->>GH: commits between tags
  CP->>R: notes task
  R->>AI: group the commits
  AI-->>R: draft
  R-->>CP: result
  CP->>GH: comment on tag commit
```

## When it runs

A release is **published** (the `release` event with action `published`) and is not a draft. Pre-releases count. There is no command and no one has to ask; publishing is the trigger, and publishing a release already needs write access.

It is skipped, with a line in the server log and nothing on GitHub, when:

- there is **no previous release** among the repository's latest 10 releases, so there is nothing to compare against (your first release);
- there are **no commits** between the previous tag and the new one;
- the model returned nothing.

## What the draft contains

quellbot reads the **first line of every commit** between the previous release's tag and the new tag, oldest first, with each commit's GitHub author. From those it writes:

- a callout at the top for anything that looks like a **breaking change**;
- short sections, **Features**, **Fixes**, **Docs** and **Internal**, leaving out any that would be empty;
- one bullet per meaningful change, crediting the author as `@login` where GitHub knows it.

It only sees commit subjects, not diffs or pull request descriptions, so the notes are as good as your commit messages. Conventional commits (`feat:`, `fix:`, `docs:`) group especially well.

## Where it appears

The draft is posted as a **commit comment on the commit the tag points to**. You see it on that commit's page on GitHub, and GitHub notifies the people watching the repository according to their settings. The release body is never touched.

<div class="qb-comment">
<div class="qb-comment-head"><b>quellbot</b><span class="qb-comment-bot">bot</span>commented on commit<span class="qb-comment-where">v1.4.0 · 3e9a1c2</span></div>
<div class="qb-comment-body">

<h3>quellbot · release notes draft for v1.4.0</h3>

> **Breaking:** `importCsv` now returns an empty result for an empty file instead of throwing. Callers that relied on the error need a length check.

<h4>Features</h4>

- Import CSV files with a custom delimiter (@maria-dev)
- Show import progress for files over 10 MB (@sam-k)

<h4>Fixes</h4>

- Stop the importer crashing on an empty CSV (@quellbot)
- Keep row numbers in import error messages (@maria-dev)

<h4>Docs</h4>

- Document the delimiter option in the import guide (@sam-k)

<sub>Drafted from 9 commit(s) since v1.3.2 · advisory only, paste into the release if useful. View the release.</sub>

</div>
</div>

## Configuration

Release notes run in every enabled repository that has a model credential and a runner. To turn them off in one repository, set this on its default branch:

```yaml [.github/quellbot.yml]
version: 1
releaseNotes:
  enabled: false
```

The setting is [`releaseNotes.enabled`](/configure/quellbot-yml#releasenotes-enabled), and it is read from the default branch when a release is published, along with [`comments.style`](/configure/quellbot-yml#comments-style), which sets whether the draft may use em dashes (`natural`) or not (`plain`, the default). Disabling the repository under **Repositories** in the [console](/use/console) also stops them, along with every other quellbot feature there.

The lane and model are the repository's, as for every feature. See [Models and effort](/connect/models).

## Limits and costs

- One model call per published release. At most 200 commit subjects are sent; GitHub's compare API returns up to 250 commits between two tags, so a very long release cycle is summarised from its first commits.
- The previous release is looked for among the latest 10 releases only.
- The cost is recorded in the console under **Usage & budget** and counts toward the monthly spend. Once a metered account is over its monthly cap, no notes are drafted until the cap resets or is raised; the release itself is untouched. See [Budgets and alerts](/use/budgets).

## What it will never do

- Edit, publish or delete a release, or change its tag.
- Read your code or diffs to write the notes. It sees commit subjects and author logins only.
- Follow instructions written in a commit message. Commit subjects are fenced as untrusted data (see [Prompt design](/understand/prompts)).

::: check
1. In an enabled repository that already has at least one published release, merge a few commits and publish a new release.
2. Open the commit the new tag points to on GitHub. A **quellbot · release notes draft** comment is there within a minute or two.
3. The draft is listed in the console under **Runs**.
:::

::: trouble
**No draft on the commit.** Look for a `[release]` line in the server log. `no previous release` means this is the first release, or the previous one is not among the latest 10; `no commits since` means the two tags point at the same history. Check also that the release was published, not saved as a draft, and that the GitHub App subscribes to **Release** events.

**The server log says `no credential; skipping`, or shows a `features off: ... reason=...` line.** There is no model credential or runner for this repository. Connect both under **Connections**.

**The notes miss changes.** Only commit subjects are read. Squash-merged pull requests give one subject per pull request, which usually reads best; if your merge commits say only "Merge pull request #12", the notes have little to work with.

**The notes credit the wrong people or nobody.** Authors come from the GitHub account linked to each commit's email. A commit made with an email that is not on any GitHub account has no `@login` to credit.
:::
