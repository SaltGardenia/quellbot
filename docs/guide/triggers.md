# Triggers & budgets

## What starts a run

| Source | How | Actor |
|---|---|---|
| **Slug on a new issue** | title starts with, or a body line starts with, a configured slug (default `fix:`) | the issue author |
| **Label** | the trigger label (default `fix-me`) is added | whoever labels it |
| **Command** | a `/fix` comment (optionally with guidance) | the commenter |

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
Real dollars per token. quellbot enforces a HARD cents ceiling per run
(DEFAULT_PER_RUN_CAP_CENTS), debited atomically per model call. Exceed it →
the run stops with budget_exceeded and the cost is reported.
```
```text [OAuth token → subscription]
Flat-rate, covered by your Claude plan. There is NO dollar cap (a cents budget
would be meaningless). Instead a runaway guard caps model calls per run
(MAX_MODEL_CALLS_PER_RUN). Cost is still metered, shown as "subscription-covered".
```
:::

## When your Claude credential has trouble

quellbot classifies upstream failures so a run ends with a clear comment, not a
crash:

| Situation | What quellbot does |
|---|---|
| Token expired / revoked (401) | marks the credential invalid, comments "reconnect your Claude credential", refuses further runs until you fix it |
| Usage / rate limit (429) | comments "hit your usage limit, try again after it resets" |
| Metered ceiling hit | `budget_exceeded` with the cost |
| Runaway loop | stopped after the max model calls |

## Honest failure

If the agent can't produce a fix it can verify, the run ends with a
**no-fix comment** explaining what it investigated, what it tried, and what a
human could add — never a low-confidence PR dressed up as a fix.
