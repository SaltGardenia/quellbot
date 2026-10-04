# 0012. Spend is bounded by accounting and a soft monthly cap

**Status:** Accepted

## Context

The first design routed every model call through a small proxy on the control plane that metered tokens and cut a run off the moment it crossed its budget. Once the credential moved to the team's own runner ([0004](/contribute/decisions/0004-compute-only-in-runners)), a proxy would have routed all model traffic back through the control plane, adding a hop and putting the team's requests in our path. A subscription credential is a flat monthly price; an API key is the real runaway risk.

## Decision

Bound spend by accounting, in the control plane:

- **Per run**, a wall-clock limit (`run.timeoutMinutes`, 30 minutes at most) after which the sandbox is stopped, and a turn limit in the CLI.
- **Per month**, a cap per account (`DEFAULT_MONTHLY_CAP_CENTS` unless the account sets its own). Before each model call, every feature checks the month's metered spend, fix runs plus activity, and holds new work once it reaches the cap (`src/features/shared/budget.ts`).
- Only **metered** credentials (API keys) count. Subscriptions are never held.
- The true hard ceiling is the spend limit the team sets with its provider, and the docs say so.

This is security invariant 5.

## Consequences

- No proxy, and no team's model traffic passes through the control plane.
- The cap is a **soft** stop: it is checked before work starts, so work already running can take the month over it. It fails open when spend cannot be read, rather than stopping every feature.
- The numbers are only as good as what the CLI reports. Today a build's cost is not reported back, so a per-run dollar limit cannot be enforced; [Known limitations](/understand/limitations) lists this.
- The per-run figure is a deployment safety limit, not a setting anyone has to size.

## Alternatives considered

- **A metering proxy with real-time cut-off.** Precise, but it puts the team's model traffic through our server, and it does not work with subscription sign-ins.
- **Trust the agent's own budget options.** Rejected: the agent runs in the untrusted environment.
- **No cap.** Rejected: an API key on a busy public repository could run up a large bill.
