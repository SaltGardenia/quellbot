# Design decisions

quellbot's shape comes from a short list of deliberate choices. Each one is written down here as a short architecture decision record (ADR): the situation, the decision, what follows from it, and what was considered instead. They are the answer to "why is it built like this?", and the first thing to read before proposing to change one of these things.

The nine security invariants in [Security model](/understand/security) are the rules every decision here serves.

## The records

| # | Decision | Status |
| --- | --- | --- |
| [0001](/contribute/decisions/0001-node-http) | The control plane is plain `node:http`, with no web framework | Accepted |
| [0002](/contribute/decisions/0002-near-zero-dependencies) | Two runtime dependencies: `postgres` and `yaml` | Accepted |
| [0003](/contribute/decisions/0003-cli-lanes) | The agents are the Claude Code and Codex CLIs, run as lanes, not an SDK | Accepted |
| [0004](/contribute/decisions/0004-compute-only-in-runners) | All model and agent work runs on runners, never on the control plane | Accepted |
| [0005](/contribute/decisions/0005-one-machine-per-run) | Every run gets a fresh machine that is destroyed afterwards | Accepted |
| [0006](/contribute/decisions/0006-fly-and-docker-runners) | Runners are Fly.io (recommended) or Docker; SSH is gone | Accepted |
| [0007](/contribute/decisions/0007-runners-hand-back-files) | A runner holds no write token: it hands its files back | Accepted |
| [0008](/contribute/decisions/0008-policy-gate) | A deterministic policy gate decides what may reach a branch | Accepted |
| [0009](/contribute/decisions/0009-fenced-prompts) | Untrusted text is fenced, with a random id per fence | Accepted |
| [0010](/contribute/decisions/0010-prompts-as-files) | Prompts are versioned Markdown files with snapshots | Accepted |
| [0011](/contribute/decisions/0011-write-access-starts-work) | Only write access starts work, and only two ways | Accepted |
| [0012](/contribute/decisions/0012-budget-by-accounting) | Spend is bounded by accounting and a soft monthly cap | Accepted |
| [0013](/contribute/decisions/0013-numbered-migrations) | The schema is numbered migrations, applied once each | Accepted |
| [0014](/contribute/decisions/0014-self-hosted-single-team) | One self-hosted instance per team, no hosted service | Accepted |
| [0015](/contribute/decisions/0015-agpl) | AGPL-3.0, with a CLA and a trademark policy | Accepted |

```mermaid
flowchart LR
  inv["Security invariants"] --> d4["0004 compute<br/>only in runners"]
  inv --> d7["0007 hand back<br/>files"]
  inv --> d8["0008 policy gate"]
  inv --> d9["0009 fenced<br/>prompts"]
  inv --> d11["0011 write access<br/>starts work"]
  d4 --> d5["0005 one machine<br/>per run"]
  d5 --> d6["0006 Fly and<br/>Docker"]
  d7 --> d8
  d1["0001 node:http"] --> d2["0002 two<br/>dependencies"]
  d2 --> d13["0013 numbered<br/>migrations"]
  d3["0003 CLI lanes"] --> d4
  d14["0014 self-hosted"] --> d15["0015 AGPL"]
  class inv accent
```

## The format

Every record has the same five parts, kept short:

```md [docs/contribute/decisions/0016-your-decision.md]
# 0016. One sentence that states the decision

**Status:** Proposed

## Context
What situation forced a choice, and which constraints applied.

## Decision
What we do, in the present tense.

## Consequences
What becomes easier, what becomes harder, and what we now have to keep true.

## Alternatives considered
Each option, and why it lost.
```

## Proposing a change

1. Open an issue or a Discussion first. A decision record changes how everyone works, so agree the direction before writing code.
2. Add the next number with **Status: Proposed**, in the same pull request as the change it records, and add it to the table above.
3. When it merges it is **Accepted**. A later record that reverses it marks the old one **Superseded by 00NN** and links forward. Records are never deleted, so the history of a decision stays readable.
