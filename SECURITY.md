# Security Policy

quellbot runs an AI agent with write access to repositories, so its security
model is the product. The design is documented in
[`.devcycle/constitution.md`](.devcycle/constitution.md) and enforced by seven
invariants that are executable release gates.

## The invariants

1. Unsigned or badly-signed webhooks are rejected with no side effects.
2. Only users with write/maintain/admin permission can trigger a run.
3. The sandbox that runs repository code holds **no** credentials of any kind.
4. Diffs touching `.github/workflows/**` are blocked before push (and the App
   never requests the `workflows` permission).
5. Runs that reach their cost ceiling abort and are recorded.
6. quellbot never pushes to a default branch and never merges.
7. Replayed webhook deliveries produce exactly one run.

Each is covered by a test. The credential-free sandbox plus deny-by-default
egress means prompt injection has no exfiltration path: the worst an injected
agent can do is produce a diff, which the deterministic policy gate then
blocks.

## Reporting a vulnerability

Please report suspected vulnerabilities privately via GitHub Security
Advisories on this repository ("Report a vulnerability"), or by email to the
maintainer. Do not open a public issue for security reports. You can expect an
acknowledgement within a few days.

## Handling secrets

A deployment's GitHub App private key, webhook secret, and Claude credential
live only in the deployer's own environment or secret store. quellbot never
persists third-party credentials and redacts secret-shaped strings from logs.
