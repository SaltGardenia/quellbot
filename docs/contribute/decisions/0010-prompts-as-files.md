# 0010. Prompts are versioned Markdown files with snapshots

**Status:** Accepted

## Context

Prompts were once string literals spread through the code. The fix prompt existed in two places, the security clause was worded seven different ways, and a change to a prompt was invisible in review because it hid inside a code diff. A prompt is behaviour: changing one changes what quellbot does for every team that runs it.

## Decision

Every prompt is a Markdown file in `prompts/`, with frontmatter (`name`, `version`, `purpose`) and a tiny template language: variables and partials, no conditionals. Shared blocks (the security clause, the output contracts, the writing style, the repository rules) are partials in `prompts/_partials/`. `src/prompts/index.ts` is the only code that reads them; it loads and checks every prompt at boot and refuses to start on a broken one.

Every rendered prompt is pinned by a snapshot in `test/fixtures/prompts/`. A changed snapshot without a version bump fails the tests.

## Consequences

- A reviewer reads a prompt change as a text diff of exactly what the model will now read.
- The security clause exists once, so it cannot drift between prompts.
- A missing variable or a misspelled partial is a boot failure, not a silently broken instruction.
- Changing a partial means bumping every prompt that includes it, which is deliberate friction.
- The build prompt is rendered on the control plane too (`src/prompts/build.ts`) and fetched by the sandbox over its task callback, so the sandbox script holds no prompt text.

## Alternatives considered

- **Inline strings.** Rejected for the reasons above.
- **A templating library.** More power than prompts should have; conditionals in particular make a prompt hard to read as plain text.
- **No snapshots.** Rejected: without them, nobody sees the rendered text a change produces.
