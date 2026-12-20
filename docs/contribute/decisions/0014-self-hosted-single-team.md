# 0014. One self-hosted instance per team

**Status:** Accepted. Amended in December 2026, see the end.

## Context

quellbot started as a hosted service with sign-up, plans, billing, an admin console and per-user tenants. Every one of those pieces was code that had nothing to do with reviewing a pull request, and the tenant model (one GitHub login per tenant) broke for organisations: a teammate signing in saw nothing. The teams quellbot is for want their code, credentials and model spend on infrastructure they control.

## Decision

quellbot is software a team runs for itself. There is no payment code anywhere.

- One instance serves the GitHub accounts in `ALLOWED_OWNERS`, or only the account that owns the GitHub App when that is unset. Deliveries for any other owner are answered, logged and ignored.
- Each user or organisation the App is installed on is an **installation account** with its own settings, credentials and runs.
- People sign in to a small console with GitHub. Who may manage an account follows GitHub: its owner, or a member of the organisation, checked with the installation's own token.
- Each team creates its own GitHub App.

## Consequences

- No billing, sign-up, terms gate, account deletion or operator console to maintain.
- The project's own instance runs exactly the code every other team runs.
- Each team does its own operations: upgrades, backups, a runner, a database. The docs carry that weight.
- One process serves one team, which is what lets some state live in memory ([0002](/contribute/decisions/0002-near-zero-dependencies)).

## Alternatives considered

- **Keep the hosted service alongside self-hosting.** Rejected: two products, and the hosted one would always pull the code toward its own needs.
- **Multi-team instances.** Not needed by the teams this is for, and a much larger isolation problem.

## Amendment, December 2026

The project's own instance at console.quellbot.dev may also serve invited accounts, for free, so that people can try quellbot without running a server. It runs the released code with no additions, and its accounts are still an `ALLOWED_OWNERS` list.

Opening it to anyone is a separate decision, and needs work first. Today an account without its own credential or runner falls back to the deployment's, and there is no limit per account on what that may cost.
