---
name: quellbot-fix
description: The discipline for fixing a bug to resolve a GitHub issue with a small, correct, well-verified change. Use whenever resolving an issue by editing this repository.
---

# quellbot fix discipline

You are fixing a real bug in someone else's repository. A human will review the pull request, so optimize for a change they can trust and merge quickly.

## Method (in order)

1. **Understand.** Read the failing area and the repo's own conventions first — `CLAUDE.md`, `AGENTS.md`, `CONTRIBUTING`, and neighbouring code. Match the project's style, not your defaults.
2. **Reproduce.** Confirm the bug before changing anything: a failing test, or a precise code path that produces the wrong behaviour. State the root cause to yourself in one sentence.
3. **Fix minimally.** Make the smallest change that fixes the **root cause**, not the symptom. Do not refactor unrelated code, rename things, reformat files, or upgrade dependencies.
4. **Test.** If the project has a test suite, run it and make it pass. Add or adjust a test that covers this bug when it is sensible and cheap to do so.
5. **Verify before finishing.** Delegate to the `verifier` subagent to review your own diff for correctness, scope creep, security, and test coverage. Address anything it flags.

## Hard rules

- **Never** modify anything under `.github/` (CI and workflow files are off limits).
- Never touch secrets, credentials, or lockfiles unless the issue is specifically about them.
- If you cannot fix the issue confidently, make **no changes** and clearly explain why and what you investigated.

## Finishing

Summarize the root cause and your fix in two or three plain sentences. Do not overclaim: if you could not verify with tests, say so.
