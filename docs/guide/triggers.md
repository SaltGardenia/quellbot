# Triggers & budgets

## Plan, then build

quellbot always writes a plan before it writes code. The plan is posted as a
comment on the issue so you can read what is about to happen, and it is reused
rather than regenerated.

A **plan is always written first**. It is posted as a comment on the issue, so
what is about to happen is readable before any code exists.

| Source | How | Result |
|---|---|---|
| **Slug on a new issue** | the title, or any body line, starts with a configured slug (`quell:`, `build:`, `fix:` by default) | plan, then a PR if auto-build is on |
| **`/build`** | comment it on any issue, optionally with guidance | plan (if there isn't one), then a PR |

A slug on a **new** issue is the only thing that starts work on its own.
`/build` is not a second trigger, it is your half of the loop: it approves a
plan that is waiting, and on an issue with no plan yet it means "plan this and
build it". Both paths require write access.

```
slug on a new issue
        │
        ▼
   plan posted  ────────────┐
        │                   │
 auto-build ON        auto-build OFF
        │                   │
        ▼                   ▼
   build → PR         wait for /build ──▶ build → PR
```

Because `/build` is always an explicit act by someone with write access, it
builds even on a repository that makes slug triggers wait.

Edit or delete the plan comment and quellbot plans again on the next `/build`.

::: tip Auto-build
On by default: quellbot plans, builds, and opens a pull request, and
**reviewing that pull request is your approval**. Turn **auto-build** off
(Triggers, or per repository) to make it stop at the plan until someone replies
`/build`.
:::

::: warning `fix-me` and `/fix` are gone
The `fix-me` **label** no longer triggers anything: a label fires on an action
maintainers use for their own triage, so it started runs nobody asked for. The
`/fix` **command** is gone too. `fix:` remains a default slug.
:::

## Labels on new issues

When an issue opens, quellbot applies up to three labels from a fixed set
(`bug`, `enhancement`, `documentation`, `question`, `security`, `performance`,
`needs-info`), creating any that are missing. The set is fixed on purpose: a
model asked to invent labels fills a repository with near-duplicates. It only
ever **adds** labels, and never closes an issue. Turn it off under Triggers.

A trigger only becomes a run if all of these pass, each recorded for audit:

```mermaid
flowchart TB
  A[trigger] --> B{signature valid?}
  B -- no --> R1[reject 401]
  B -- yes --> C{delivery already seen?}
  C -- yes --> R2[stop: replay]
  C -- no --> D{actor has write+?}
  D -- no --> R3[comment: not authorized]
  D -- yes --> E{config valid?}
  E -- no --> R4[comment: config error]
  E -- yes --> F{credential + budget ok?}
  F -- no --> R5[comment: refused]
  F -- yes --> G{active run for this issue?}
  G -- yes --> R6[coalesce]
  G -- no --> H[run]
```

## Budgets depend on your credential's cost model

This is the key design point:

::: code-group
```text [API key → metered]
Real dollars per token. The gateway debits every model call atomically against
a per-run safety limit set by the deployment, so one runaway run cannot spend
without end. Reach it → the run stops with budget_exceeded and the cost is
reported. What you set is the MONTHLY cap, under Usage & budget.
```
```text [Subscription → flat-rate]
Covered by your Claude or ChatGPT plan. There is NO dollar cap (a cents budget
would be meaningless). Instead a runaway guard caps model calls per run.
Cost is still metered, shown as "subscription-covered".
```
:::

## When your Claude credential has trouble

quellbot classifies upstream failures so a run ends with a clear comment, not a
crash:

| Situation | What quellbot does |
|---|---|
| Token expired / revoked (401) | marks the credential invalid, comments "reconnect your Claude credential", refuses further runs until you fix it |
| Usage / rate limit (429) | comments "hit your usage limit, try again after it resets" |
| Per-run safety limit hit | `budget_exceeded` with the cost |
| Runaway loop | stopped after the max model calls |

## Honest failure

If the agent can't produce a fix it can verify, the run ends with a
**no-fix comment** explaining what it investigated, what it tried, and what a
human could add — never a low-confidence PR dressed up as a fix.
