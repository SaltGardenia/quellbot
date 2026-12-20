# 0004. All model and agent work runs on runners, never on the control plane

**Status:** Accepted

## Context

Early on, builds ran on runner machines but reviews, CI triage and replies called the CLI inside the control plane, because they only read a diff or a log. The control plane holds the GitHub App's private key, the webhook secret, `SECRET_KEY` and every account's encrypted credentials. A model reading hostile text in that process is one prompt injection away from all of them, and the control plane's cost and load grew with every review.

## Decision

The control plane runs no model and no agent CLI, for any feature. Every plan, build, review, reply, CI triage, label and release-notes draft is a run on a runner. If no runner resolves for an account, the feature is **off** for that account and the log says why. There is no in-process fallback, and adding one is not accepted.

This is security invariant 8. It is enforced in `resolveEngine` (`src/features/shared/engine.ts`) and `runPlan`, which return nothing without a runner, and by the absence of any lane code that could run locally.

## Consequences

- The process with the secrets never shares memory, a filesystem or an environment with an agent.
- The control plane's cost is flat: one small machine, whatever the volume of work.
- Model work runs on infrastructure the team chose, with the credential it connected.
- A runner is required to use quellbot at all. Setup has one more step, and a misconfigured runner turns features off. The `features off: ... reason=...` log line and the comments on issues exist to make that visible.
- Every prompt run pays a machine start, a few seconds on Fly.

## Alternatives considered

- **Run read-only features on the control plane.** Rejected: "read-only" still means a model reading attacker-written text next to the App's private key.
- **A fallback to the control plane when no runner is connected.** Rejected: a silent fallback is exactly the path that would leak secrets, and the one most likely to be taken by accident.
- **A long-lived worker per account for quick work.** See [0005](/contribute/decisions/0005-one-machine-per-run).
