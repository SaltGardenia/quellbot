# 0012. Spend is bounded by accounting and a soft monthly cap

**Status:** Accepted (amended when runners began enforcing the per-run limits)

## Context

The first design routed every model call through a small proxy on the control plane that metered tokens and cut a run off the moment it crossed its budget. Once the credential moved to the team's own runner ([0004](/contribute/decisions/0004-compute-only-in-runners)), a proxy would have routed all model traffic back through the control plane, adding a hop and putting the team's requests in our path. A subscription credential is a flat monthly price; an API key is the real runaway risk.

## Decision

Bound spend by accounting, in the control plane:

- **Per run**, enforced in the runner: a wall clock (`run.timeoutMinutes`, 30 minutes at most) that every step of the sandbox runs under and after which the backend stops it, the CLI's turn limit (`MAX_MODEL_CALLS_PER_RUN` for a build), and on an Anthropic API key the CLI's spend limit (`DEFAULT_PER_RUN_CAP_CENTS`). The sandbox entrypoint sets them before the agent starts, and reports back what the run cost and why it stopped early; the control plane records the cost and ends the run for that reason.
- **Per month**, a cap per account (`DEFAULT_MONTHLY_CAP_CENTS` unless the account sets its own). Before each model call, every feature checks the month's metered spend, fix runs plus activity, and holds new work once it reaches the cap (`src/features/shared/budget.ts`).
- Only **metered** credentials (API keys) count. Subscriptions are never held.
- The true hard ceiling is the spend limit the team sets with its provider, and the docs say so.

This is security invariant 5.

## Consequences

- No proxy, and no team's model traffic passes through the control plane.
- The cap is a **soft** stop: it is checked before work starts, so work already running can take the month over it. It fails open when spend cannot be read, rather than stopping every feature.
- The numbers are only as good as what the CLI reports. The Claude Code CLI checks its spend limit between model calls, so a run can go over by its last call. The Codex CLI has no turn or spend setting and reports no dollar cost, so a Codex run is bounded by the wall clock. [Known limitations](/understand/limitations) lists both.
- The per-run figure is a deployment safety limit, not a setting anyone has to size.

## Alternatives considered

- **A metering proxy with real-time cut-off.** Precise, but it puts the team's model traffic through our server, and it does not work with subscription sign-ins.
- **Rely on the CLI's budget options alone.** Not enough: the agent runs in the untrusted environment and holds the credential, so an injected agent could spend outside the CLI. The CLI's limits bound a well-behaved run; the wall clock, the monthly cap and the provider's spend limit are the backstops.
- **No cap.** Rejected: an API key on a busy public repository could run up a large bill.
