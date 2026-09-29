# quellbot

Read [AGENTS.md](AGENTS.md) and follow it. It is the single source of truth
for how to work in this repository: what quellbot is, the technology rules,
the layout, the nine security invariants, and how to test.

Claude-specific notes:

- The Claude Code settings the runners use live in `sandbox/claude-home/`.
  That directory configures the agent quellbot runs for its users, not you;
  change it only when the task is about runner behaviour.
- Keep this file short. Anything that applies to every coding agent belongs in
  AGENTS.md.
