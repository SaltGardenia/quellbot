# 0007. A runner holds no write token: it hands its files back

**Status:** Accepted

## Context

A build runner runs an agent that may have been steered by a hostile issue. Earlier versions gave the runner a token that could push, so it pushed a branch and the control plane gated the diff afterwards, deleting the branch when the gate refused it. That left a window in which a refused change existed on a branch, and a token in the hostile environment that could push elsewhere. An even earlier design shipped the workspace in and out through signed object-storage URLs, which meant running an object store.

## Decision

The runner gets a clone token that can only read the one repository it works on (`contents: read`, minted per run). When the agent finishes, the sandbox posts every changed file, with its git mode and content, to a per-run `RESULT_URL`. The control plane:

1. checks the upload's shape (`parseFixUpload`), refusing absolute paths, `..`, `.git`, unknown modes and bad encodings;
2. refuses on sight hard-deny paths, new symlinks and new submodules, writing nothing for them (`splitUpload`);
3. writes the rest as a tree and a commit on the pinned base that **no branch points at** (`stageCommit`);
4. reads GitHub's own diff of that commit and runs the policy gate on it ([0008](/contribute/decisions/0008-policy-gate));
5. only if the gate passes, points `quellbot/issue-N` at the commit and opens the pull request.

This is security invariant 4.

## Consequences

- A runner cannot push, open a pull request or reach another repository, whatever the agent does.
- A refused change never exists on a branch.
- The gate judges GitHub's diff of what would be published, not the runner's description of it.
- A change blocked for its content (a secret-shaped line, too many lines) was already staged as an unreferenced commit, which stays fetchable by id until GitHub collects it. This is documented in [Known limitations](/understand/limitations).
- The sandbox image and the server must speak the same protocol; an older image's builds fail.

## Alternatives considered

- **A write token in the runner, gate after the push.** Rejected: a token in the hostile environment, and a window where the refused change is on a branch.
- **A git bundle uploaded to object storage.** Works, but needs an object store in every deployment for something an HTTP POST does.
- **Gate the runner's own diff.** Rejected: the runner is the untrusted party; the diff that counts is GitHub's.
