# Security Policy

quellbot runs an AI agent with write access to repositories, so its security
model is the product. The design is documented in
[`.devcycle/constitution.md`](.devcycle/constitution.md) and enforced by eight
invariants that are executable release gates.

## The invariants

1. Unsigned or badly-signed webhooks are rejected with no side effects.
2. Only users with write/maintain/admin permission can trigger a run.
3. A runner's environment carries only **your own** credential, on **your own**
   infra, plus a short-lived scoped clone token, and its egress is
   deny-by-default. Work that executes repository code runs in an ephemeral
   machine destroyed after the run.
4. Diffs touching `.github/workflows/**` are blocked before push (and the App
   never requests the `workflows` permission).
5. Runs that reach their cost ceiling abort and are recorded. The monthly cap
   holds new work of every kind once month-to-date spend crosses it; it is a
   soft stop, so set a hard spend limit with your model provider too.
6. quellbot never pushes to a default branch and never merges.
7. Replayed webhook deliveries produce exactly one run.
8. The control plane runs no model or CLI agent. With no runner connected the
   compute features are off; there is no control-plane fallback.

Each is covered by a test. Deny-by-default egress means prompt injection has no
exfiltration path: the worst an injected agent can do is produce a diff, which
the deterministic policy gate then blocks.

## Reporting a vulnerability

Email **security@quellbot.dev** (or support@quellbot.dev). Please do not report
security issues in a public forum. You can expect an acknowledgement within a
few days.

## Handling secrets

The GitHub App private key and webhook secret live only in the control plane's
own secret store.

A user's model credential and Fly token ARE persisted, encrypted at rest
(AES-256-GCM), because a run has to be started on their behalf when a webhook
arrives and nobody is at a keyboard. They are decrypted only to hand to a
machine in that user's own infrastructure, and are removed when the user
disconnects them. Secret-shaped strings are redacted from logs.
