# Security model

quellbot runs an AI agent with write access to your repositories, so its
security posture *is* the product. These invariants are enforced by code and
covered by tests.

## The invariants

| # | Invariant |
|---|---|
| 1 | Unsigned / badly-signed webhooks are rejected with no side effects |
| 2 | Only users with write/maintain/admin permission can trigger a run |
| 3 | For API keys, the model credential never leaves the control-plane gateway |
| 4 | Diffs touching `.github/workflows/**` are blocked (and the App lacks the `workflows` permission) |
| 5 | API-key runs stop at a hard cost ceiling |
| 6 | quellbot never pushes to a default branch and never merges |
| 7 | Replayed webhook deliveries produce exactly one run |

## The policy gate

Before any pull request, the control plane inspects the proposed diff with
**deterministic** checks (not model judgment):

```mermaid
flowchart TB
  D[Proposed diff] --> H{Hard-deny path?}
  H -- yes --> X[Block]
  H -- no --> S{Secret-shaped string added?}
  S -- yes --> X
  S -- no --> Z{Over size / file limits?}
  Z -- yes --> X
  Z -- no --> Y{Symlink or submodule added?}
  Y -- yes --> X
  Y -- no --> OK[Allow → open PR]
```

A blocked diff never becomes a PR; on the remote runners the pushed branch is
deleted.

## Where your credential lives

- **API key** — injected upstream by the gateway only; the sandbox sees a
  single-run gateway token, never the key.
- **Subscription OAuth token in self-host mode** — passed to *your own* runner
  (Fly Machine or SSH host) so the agent can authenticate. This is your
  infrastructure. The stricter multi-tenant posture keeps it in the gateway
  too, at the cost of exposing the gateway publicly.

Secret-shaped strings are redacted from logs, and quellbot persists no
third-party credentials.

## Reporting a vulnerability

Please report privately via GitHub Security Advisories on the repository, or by
email to the maintainer. Don't open a public issue for security reports.
