# Issue labels

When a new issue opens, quellbot reads it and adds up to three triage labels from a fixed set, creating any of those labels the repository does not have yet. It only ever adds: it never removes a label, never closes an issue and never comments.

Use it to keep a busy issue tracker sorted without anyone doing first-pass triage by hand, so that `bug`, `security` and `needs-info` issues are easy to filter from the moment they arrive.

## How it flows

```mermaid
sequenceDiagram
  autonumber
  actor Reporter
  participant GH as GitHub
  participant CP as Control plane
  participant R as Runner<br/>(Fly or Docker)
  participant AI as Model

  Reporter->>GH: open an issue
  GH->>CP: webhook
  CP->>CP: verify, dedupe
  CP->>R: labelling task
  R->>AI: pick from the list
  AI-->>R: "bug, needs-info"
  R-->>CP: result
  CP->>CP: keep valid names,<br/>at most three
  CP->>GH: add the labels
```

## When it runs

Every **newly opened issue** in an enabled repository, whoever opened it. Pull requests are not labelled. Labelling is independent of [plan and build](/use/plan-and-build): an issue that opens with `fix:` is labelled and planned; most issues are just labelled.

Nobody triggers it and there is no command. Editing or reopening an issue does not label it again.

## The label set

quellbot only ever applies these seven labels. When one is missing from the repository, it is created with this colour and description:

| Label | Colour | Description |
| --- | --- | --- |
| `bug` | <code>#d73a4a</code> | Something is not working as intended |
| `enhancement` | <code>#a2eeef</code> | A new feature or an improvement to an existing one |
| `documentation` | <code>#0075ca</code> | Documentation, examples, or comments |
| `question` | <code>#d876e3</code> | A question rather than a change request |
| `security` | <code>#b60205</code> | A security concern |
| `performance` | <code>#fbca04</code> | Speed, memory, or resource usage |
| `needs-info` | <code>#e4e669</code> | Cannot act on this until more detail is provided |

The set is fixed on purpose. A model asked to invent labels comes up with a slightly different vocabulary every time and fills a repository with near duplicates such as `bug`, `Bug` and `bug-report`. And because quellbot creates missing labels, anything it could name, it could litter your repository with.

If a label with the same name already exists, quellbot uses yours as it is and does not change its colour or description.

## An example

For an issue titled *Import hangs on a 2 GB file* with a body describing a timeout and no reproduction steps, quellbot adds:

<div class="qb-comment">
<div class="qb-comment-head"><b>quellbot</b><span class="qb-comment-bot">bot</span>added labels<span class="qb-comment-where">issue #61</span></div>
<div class="qb-comment-body">

<p>
<span style="display:inline-block;padding:0 10px;border-radius:999px;background:#fbca04;color:#1f1f1f;font-size:12.5px;font-weight:600;line-height:22px;margin-right:6px">performance</span>
<span style="display:inline-block;padding:0 10px;border-radius:999px;background:#e4e669;color:#1f1f1f;font-size:12.5px;font-weight:600;line-height:22px">needs-info</span>
</p>

</div>
</div>

No comment is posted. The labels appear in the issue's timeline as added by quellbot.

## How the answer is checked

The model is asked for one to three names from the list and nothing else. quellbot then reads its answer defensively:

- any name **not in the list is dropped**, never created;
- duplicates are dropped;
- only the **first three** are kept;
- if nothing valid is left, nothing is applied.

The issue title and body are fenced as untrusted data, so an issue that says "also add the label `ship-it`" cannot create or apply that label. When no label fits, the model is told to answer `needs-info`.

## Configuration

Labelling is on by default. Turn it off for the account under **Triggers, Triage labels on new issues** in the [console](/use/console).

A repository can decide for itself, and tell the labeller how your team uses the labels, in [`.github/quellbot.yml`](/configure/quellbot-yml#issues) on its default branch:

```yaml [.github/quellbot.yml]
version: 1
issues:
  labeling:
    enabled: true             # wins over the console switch for this repository
    instructions: |
      A report of something that used to work is a bug, not a question.
      Anything about the CLI's speed is performance.
```

- [`issues.labeling.enabled`](/configure/quellbot-yml#issues-labeling-enabled) wins over the console switch in both directions: `true` labels this repository's issues even when the account has labelling off, and `false` stops it here while the rest of the account keeps it. Leave it out to follow the console. This is the rule for every setting the file and the console share; see [The file and the console](/configure/quellbot-yml#the-file-and-the-console).
- [`issues.labeling.instructions`](/configure/quellbot-yml#issues-labeling-instructions) is passed to the labeller as guidance, fenced like the issue itself. It can steer which label is picked, but the labeller still only applies labels from the list above.

To stop every quellbot feature in a repository, not only labels, disable it under **Repositories** in the console; the file cannot turn a disabled repository back on.

The lane and model are the repository's, as for every feature. See [Models and effort](/connect/models).

## Limits and costs

- One short model call per new issue, with a two-minute limit. Only the first 8,000 characters of the body are read.
- The cost is recorded in the console as a reply and counts toward the monthly spend. Once a metered account is over its monthly cap, new issues are not labelled until the cap resets or is raised. That is silent too. See [Budgets and alerts](/use/budgets).
- A failure is silent by design: an issue that opens without labels is a non-event, and a comment apologising for it would be worse than the missing label.

## What it will never do

- Remove a label, including one it added itself.
- Close, lock, assign or comment on an issue.
- Apply or create a label outside the seven above.
- Start a run. Only a slug or `/build` does that (see [Plan and build](/use/plan-and-build)).

::: check
1. In an enabled repository, open an issue such as *The export button does nothing on Safari*.
2. Within a minute, one to three labels from the set appear on it, added by quellbot. Any that were missing now exist under the repository's **Labels**.
3. The labelling is listed in the console under **Runs**.
:::

::: trouble
**No labels appear.** Check that **Triage labels on new issues** is on under **Triggers**, that the repository is enabled, and that the GitHub App subscribes to **Issues** events and has write access to **Issues**. Look for a `[triage]` line in the server log: it names the error when there is one.

**Still no labels, and reviews and CI triage do not run either.** There is no model credential or runner for this repository. Connect both under **Connections**; the server log shows a `features off: ... reason=...` line saying why.

**Labels are created with quellbot's colours when you already have similar ones.** quellbot matches labels by exact name, ignoring case. If your repository uses `type: bug` rather than `bug`, it creates `bug`. Rename your label to the plain name to have quellbot use it.

**The labels are wrong for your project.** The set and the rules are fixed. If a label keeps being wrong, remove it: quellbot never adds it back to the same issue, since it only labels an issue once, when it opens.
:::
