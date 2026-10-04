# Security model

quellbot runs an AI agent with write access to your repositories, so its
security posture *is* the product. These invariants are enforced by code and
covered by tests.

## The invariants

| # | Invariant |
|---|---|
| 1 | Unsigned / badly-signed webhooks are rejected with no side effects |
| 2 | Only users with write/maintain/admin permission can trigger a run |
| 3 | A runner carries only your own credential on your own infra, plus a read-only clone token for the one repository it works on, with deny-by-default egress; executing work runs in an ephemeral machine |
| 4 | Diffs touching `.github/workflows/**` are blocked (and the App lacks the `workflows` permission) |
| 5 | Runs stop at a hard per-run cost ceiling set by the deployment, and the monthly cap holds new work of every kind |
| 6 | quellbot never pushes to a default branch and never merges |
| 7 | Replayed webhook deliveries produce exactly one run |
| 8 | The control plane runs no model/CLI agent; with no runner connected, compute features are off (no fallback) |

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

A blocked diff never becomes a PR, and never reaches a branch. The runner holds
no token that can push: it hands the changed files back, the control plane
writes them as a commit that no branch points at, runs the gate on that
commit's diff, and only moves the `quellbot/issue-N` branch to it when the gate
passes. Workflow files, symlinks and submodules are not even written into that
commit; the gate refuses them on sight.

## Where your credential lives

- **API key or subscription token**: passed to *your own* runner (a Fly Machine in
  your own account) so the agent can authenticate. That machine is your
  infrastructure, and it is destroyed when the run ends.

Your model credential and Fly token **are** stored, encrypted at rest
(AES-256-GCM), because a run has to start when a webhook arrives and nobody is
at a keyboard. They are decrypted only to hand to a machine in your own
infrastructure, and are removed when you disconnect them. Secret-shaped strings
are redacted from logs.

## Reporting a vulnerability

Report it privately through GitHub's
[Report a vulnerability](https://github.com/abdulmunimjemal/quellbot/security/advisories/new)
form on the repository's Security tab. Please do not report security issues in
a public issue or Discussion. You can expect an acknowledgement within a few
days. The full policy is in
[SECURITY.md](https://github.com/abdulmunimjemal/quellbot/blob/main/SECURITY.md).
