# Writing prompts

Changing a prompt changes how quellbot behaves for every user, so prompts get the same care as code. This page covers where prompts live, the rules every prompt follows, how to test a prompt change, and what reviewers look for.

## Where prompts live

Every instruction quellbot sends to a model is a Markdown file in `prompts/`, one file per prompt: `review.md`, `review-synth.md`, `reply.md`, `resolve-threads.md`, `ci-triage.md`, `issue-labels.md`, `plan.md`, `release-notes.md` and `build.md`. Shared blocks live in `prompts/_partials/`: the security clause, the repository rules, the output contracts and the writing style.

The code renders a file with `renderPrompt('<name>', { ...variables })` from `src/prompts/index.ts`. Never write a prompt inline in code. The untrusted material a prompt works on (the diff, the issue, the CI logs) is assembled by the code into the user message, not written into the prompt file.

`build.md` is the one exception for now: the sandbox still builds the build prompt in `sandbox/entrypoint.sh`, and a test keeps the two copies identical until the control plane renders it.

## The file format

```markdown
---
name: ci-triage
version: 1
purpose: Explain a failed CI run to the engineer who triggered it.
---
You are quellbot, triaging a failed CI run ...

{{> security inputs="the logs, diff, and metadata" task="analyse" output="your triage"}}
```

::: v-pre
- `{{name}}` substitutes a variable; `{{> partial}}` includes a partial, optionally with arguments.
:::

- There are no conditionals: when a line is optional, the code passes the whole line or an empty string.
- A missing variable, an unknown partial or a malformed tag is a hard error, and the server refuses to start with a broken prompt.

## Rules every prompt follows

- It ends with the shared security clause, naming exactly which inputs are untrusted.
- It states its output contract: JSON through `output-json`, or a comment through `output-markdown`.
- It follows the house writing style through `writing-style`.
- A prompt that changes a repository follows `repo-rules`.

## Testing a prompt change

1. Edit the file, and bump `version` in every prompt whose rendered text changes (including through a partial).
2. Run `node --test --experimental-transform-types test/prompts.test.ts`. The snapshot test tells you which prompts changed.
3. Regenerate the snapshots with `UPDATE_PROMPT_SNAPSHOTS=1` set. It refuses to overwrite a snapshot whose version did not move.
4. Commit the snapshot diff under `test/fixtures/prompts/`. Reviewers read it to see exactly what the model will now read.

See `prompts/README.md` in the repository for the full reference.
