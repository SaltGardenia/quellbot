# 0005. Every run gets a fresh machine that is destroyed afterwards

**Status:** Accepted

## Context

Once all model work moved to runners ([0004](/contribute/decisions/0004-compute-only-in-runners)), there was a trade-off between speed and separation. A build runs repository code and tests that may be hostile, so it wants a machine nobody else has touched. A reply only reads a diff and wants an answer in seconds. The design considered a per-account warm worker, started on demand and stopped when idle, for the quick work.

## Decision

Every run, of every kind, starts a fresh sandbox from the sandbox image and removes it when the run ends. On Fly it is an `auto_destroy` machine with restarts off; on Docker an `AutoRemove` container. Nothing is cached between runs: no clone, no credential, no home directory. A prompt run's sandbox is watched while it runs, so one that dies without answering ends the run at once.

## Consequences

- Nothing one run does can be seen by the next run, or by another repository or account.
- There is no machine lifecycle to reconcile, and no idle cost: a team pays for runner time only while quellbot is working.
- Each run pays a cold start, and a planning run a fresh shallow clone. On Fly that is seconds, which is acceptable for comments that already take a model call.
- A per-run token, URL and environment are the whole interface to a sandbox, which keeps the protocol small ([0007](/contribute/decisions/0007-runners-hand-back-files)).

## Alternatives considered

- **A per-account warm worker** for replies and quick triage. Faster, but a long-lived machine that holds a credential and a checkout between runs, and a lifecycle to manage. Not built; it can be revisited if latency becomes the main complaint, with a new record.
- **A shared pool of warm machines.** Rejected: work from different accounts would share machines.
- **Reuse a machine for a whole pull request's reviews.** Rejected for the same reason as the warm worker, at a smaller scale.
