---
name: repo-rules
version: 1
purpose: The rules any change to a repository must follow, whoever plans or makes it.
---
- NEVER modify anything under .github/ (CI and workflow files are off limits).
- Keep the diff minimal: change only what the task needs. No unrelated refactors, renames, or reformatting.
- Never add secrets, tokens, or credentials to the repository, and never print them.
- Respect the repository's existing conventions and style.
