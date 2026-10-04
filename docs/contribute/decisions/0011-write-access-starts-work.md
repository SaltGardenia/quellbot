# 0011. Only write access starts work, and only two ways

**Status:** Accepted

## Context

A run spends the team's model budget and runs an agent on the team's code. Earlier versions had four triggers: a slug, a `fix-me` label, a `/fix` command and `/build`, plus a setting that let an issue's author start a run without write access. Labels fired on ordinary triage and started runs nobody asked for, three spellings for one behaviour made quellbot hard to predict, and the author setting let anyone who could open an issue spend the budget.

## Decision

Work starts in exactly two ways, and both need write, maintain or admin permission on the repository, read from GitHub and never from the payload:

- **A slug on a newly opened issue**: the title, or the start of a body line, begins with a configured slug (`quell:`, `build:`, `fix:` by default).
- **`/build`** as the start of a comment on an issue, optionally followed by guidance.

The permission check happens before planning, because a plan spends tokens too, and again before the build. An unreadable permission counts as none. Asking for an answer on a pull request (`/review`, `/explain`, a mention) takes the same access by default; a repository can open answers to anyone with `review.allowAnyCommenter`, read from its default branch only. The automatic review of a new pull request needs no permission, because the account chose to review every pull request.

This is security invariant 2.

## Consequences

- quellbot is predictable: a label, an edit or a stranger's comment never starts anything.
- An outside contributor's good issue waits for a maintainer to reply `/build`.
- The retired keys (`trigger.label`, `trigger.command`, `trigger.removeLabelOnPr`, `trigger.allowAuthorTrigger`) are ignored with a warning for one release, so an upgrade does not break a repository's whole config.
- A refused trigger is silent on the issue, so quellbot cannot be used to spam comments.

## Alternatives considered

- **Keep the label trigger.** Rejected: labels are for a team's own triage.
- **Let issue authors trigger.** Rejected: it lets anyone who can open an issue spend the team's budget.
- **Reply to every refused trigger.** Rejected: an easy way for strangers to make quellbot comment.
