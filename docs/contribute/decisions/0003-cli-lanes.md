# 0003. The agents are the Claude Code and Codex CLIs, run as lanes, not an SDK

**Status:** Accepted

## Context

quellbot needs an agent loop that reads code, edits files and runs tests. The first design embedded the Claude Agent SDK in the sandbox. Teams also want to use the subscription they already pay for, Claude or ChatGPT, and some prefer OpenAI's models to Anthropic's. Each provider ships a command-line agent that is well maintained, understands a subscription sign-in, and is what developers already use at their desks.

## Decision

Run the real CLIs, `claude` (Claude Code) and `codex` (OpenAI Codex), as child processes inside the runner. Each is a **lane**. An account picks a default lane, a model and, on Codex, an effort, and each repository can override them. Both CLIs are installed in the sandbox image at pinned versions, and `sandbox/entrypoint.sh` picks one from the `LANE` variable. The control plane knows the lanes only as data: `src/lanes/model-catalog.ts` is the one place model ids are named.

## Consequences

- A subscription sign-in works, because the CLI that understands it is the one running.
- The agent behaves like the tool people know, with its own skills and subagents (`sandbox/claude-home/`).
- Both lanes get the same prompts, the same fences and the same security clause; the build prompt is rendered once from `prompts/build.md`, and only its verification step differs by lane.
- We depend on each CLI's flags and output format. Pinning the versions in the image, and bumping them on purpose, keeps that under control.
- Cost reporting is whatever the CLI reports, which is uneven across lanes.

## Alternatives considered

- **The Claude Agent SDK.** A fine loop, but tied to one provider, a separate dependency to keep in step with the CLI, and no subscription sign-in path for other providers.
- **The raw Messages API with our own tool loop.** Weeks of work to reach the CLIs' quality, and ours to maintain forever.
- **Run the CLI on the control plane.** Rejected by [0004](/contribute/decisions/0004-compute-only-in-runners).
