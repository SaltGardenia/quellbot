# Writing prompts

Changing a prompt changes how quellbot behaves for every user, so prompts get the same care as code. This page covers where prompts live, the rules every prompt follows, how to test a prompt change, and what reviewers look for.

## Where prompts live

Every instruction quellbot sends to a model is a Markdown file in `prompts/`, one file per prompt: `review.md`, `review-synth.md`, `reply.md`, `resolve-threads.md`, `ci-triage.md`, `issue-labels.md`, `plan.md`, `release-notes.md` and `build.md`. Shared blocks live in `prompts/_partials/`: the security clause, the repository rules, the output contracts and the writing style.

The code renders a file with `renderPrompt('<name>', { ...variables })` from `src/prompts/index.ts`. Never write a prompt inline in code. The untrusted material a prompt works on (the diff, the issue, the CI logs) is assembled by the code into the user message, not written into the prompt file.

`build.md` is rendered the same way, by `buildPrompt()` in `src/prompts/build.ts`, and sent to the sandbox over the task callback. The sandbox script holds no prompt text, so a change to `build.md` needs no change to `sandbox/entrypoint.sh`. The build prompt is also the working method for both lanes: keep the method there rather than in a lane-specific file such as a Claude skill.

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

- It ends with the shared security clause, naming exactly which inputs are untrusted. The clause carries the trust rule, so a prompt never restates it and never calls anything "trusted" on its own.
- It states its output contract: JSON through `output-json`, or a comment through `output-markdown`.
- It follows the house writing style through `writing-style`.
- A prompt that changes a repository follows `repo-rules`.

## Fencing untrusted text

Every value in a user message that came from GitHub, from the repository or from an earlier model step goes through `fence(kind, text)` from `src/prompts/fence.ts`. It wraps the text in an `<untrusted>` tag with a random id per fence and defuses anything in the text that looks like a fence tag, so the text cannot close its fence early. The only unfenced text a user message may carry, besides quellbot's own headings, is a maintainer's `/build` text, written with `maintainerInstruction(text)`.

- Fence every piece: a title, a branch name or a job name is as attacker-controlled as a body or a log.
- Keep headings such as `REVIEW INSTRUCTIONS` outside the fence and the text inside it.
- A new builder gets the red-team fixtures in `test/fixtures/injection/` run through it in `test/injection.test.ts`.

See [Prompt design](/understand/prompts) for the trust model the fences serve.

## Testing a prompt change

1. Edit the file, and bump `version` in every prompt whose rendered text changes (including through a partial).
2. Run `node --test test/prompts.test.ts`. The snapshot test tells you which prompts changed.
3. Regenerate the snapshots with `UPDATE_PROMPT_SNAPSHOTS=1` set. It refuses to overwrite a snapshot whose version did not move.
4. Commit the snapshot diff under `test/fixtures/prompts/`. Reviewers read it to see exactly what the model will now read.

See `prompts/README.md` in the repository for the full reference.
