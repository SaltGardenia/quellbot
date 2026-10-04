# 0008. A deterministic policy gate decides what may reach a branch

**Status:** Accepted

## Context

Prompt injection cannot be prevented: anyone who can write an issue, a pull request or a file can put instructions in front of the model. What can be controlled is which changes become a pull request. A second model reviewing the diff would be fooled by the same text that fooled the first.

## Decision

Before any branch moves, the control plane runs `runPolicyGate` (`src/domain/policy.ts`): plain code, no model, over GitHub's diff of the staged commit. It returns every reason it would block, not just the first. In order:

1. **Protected paths**, not configurable: `.github/workflows/**`, `.github/actions/**`, `action.yml`, `action.yaml`, `CODEOWNERS` in the root, `.github/` or `docs/`, `.github/FUNDING.yml`, `.gitmodules`, `.git/**`.
2. **New symlinks and submodules**, never allowed.
3. **The repository's `paths.deny`**, then **`paths.allow`** when set.
4. **Size ceilings**: at most 40 files and 3000 changed lines, which a repository can lower but not raise, and binaries under 200 KB.
5. **A secret scan** over added lines; the matched text is never recorded.

Then only a branch named `quellbot/...`, never the default branch or the base, may be moved (`isPublishableBranch`). The GitHub App also does not hold the `workflows` permission, so GitHub would refuse a workflow edit even if the gate had a bug.

## Consequences

- A model that was talked into something still cannot publish it.
- The gate is pure, fast and exhaustively unit tested; it is the safest file in the repository to change, and the most carefully reviewed.
- It is a blunt instrument: a legitimate change to a workflow can never be made by quellbot, by design.
- The secret patterns are a fixed list and do not catch every format.

## Alternatives considered

- **A model reviewing the diff.** Useful as advice, which is what PR review is; never as the gate.
- **Trust the agent's report of what it changed.** Rejected: the agent is the untrusted party.
- **Let a repository unlock protected paths.** Rejected: the repository config can be changed by the same pull request that wants the unlock.
