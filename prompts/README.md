# Prompts

Every instruction quellbot sends to a model lives in this directory, one
Markdown file per prompt. Nothing model-facing is written inline in the code:
the code renders these files with `src/prompts/index.ts` and passes the result
to the lane CLI as the system prompt. The untrusted material a prompt works on
(the diff, the issue, the CI logs) is not here; the code assembles it into the
user message.

## Layout

| File | Used for | Rendered by |
| --- | --- | --- |
| `review.md` | Reviewing a pull request (or one part of a large one), returning JSON | `src/shared/review.ts` |
| `review-synth.md` | Merging the per-part verdicts of a large review into one summary | `src/shared/review.ts` |
| `reply.md` | Answering a comment or mention on a pull request | `src/shared/review.ts` |
| `resolve-threads.md` | Deciding which of quellbot's own review comments new commits addressed | `src/shared/review.ts` |
| `ci-triage.md` | Explaining a failed CI run | `src/shared/ci.ts` |
| `issue-labels.md` | Labelling a new issue from the fixed taxonomy | `src/shared/triage.ts` |
| `plan.md` | Writing an implementation plan for an issue | `src/shared/plan.ts` |
| `release-notes.md` | Drafting release notes for a published release | `src/server/main.ts` |
| `build.md` | Fixing or building an issue inside the sandbox | see below |
| `_partials/` | Shared blocks included by the prompts above | |

The partials:

- `security.md`: the one security clause every prompt carries. It takes three
  arguments: `inputs` (what is untrusted), `task` (what the model does with it)
  and `output` (the only thing it may output).
- `repo-rules.md`: the rules any change to a repository follows (`.github/` is
  off limits, a minimal diff, no secrets, the repository's own conventions).
- `output-json.md` and `output-markdown.md`: the output contract for a reply
  that is parsed as JSON, or posted as a comment.
- `writing-style.md`: the house writing style (no em dashes).

`build.md` is the text the sandbox entrypoint (`sandbox/entrypoint.sh`) sends
today. The sandbox still builds that prompt in bash, so `build.md` mirrors it
word for word, and a test fails if the two drift apart. Once the control plane
renders the build prompt and ships it to the runner, the bash copy goes away
and `build.md` adopts the shared partials.

## File format

Each file starts with a small frontmatter block, then the prompt text:

```markdown
---
name: ci-triage
version: 1
purpose: Explain a failed CI run to the engineer who triggered it.
---
You are quellbot, triaging a failed CI run ...

{{> security inputs="the logs, diff, and metadata" task="analyse" output="your triage"}}
```

- `name` must match the file name.
- `version` is a whole number starting at 1. Bump it whenever the rendered
  wording changes, including a change to a partial the prompt includes.
- `purpose` is one line on what the prompt is for.

The template language has two tags and nothing else:

- `{{name}}` substitutes a variable the code passes in.
- `{{> partial}}` includes `_partials/partial.md`. A partial can take
  arguments, `{{> partial key="value"}}`; inside it, an argument wins over a
  variable of the same name.

There are no conditionals or loops: when a line is optional, the code passes
the whole line (or an empty string) as a variable.

Mistakes are hard errors, never a silently broken prompt: a missing variable,
an unknown partial, a partial cycle, a malformed tag or bad frontmatter. Files
are read once, and every partial reference is checked when they load, so a
broken prompt stops the server at boot. A variable's value is inserted as-is
and never scanned for tags, so untrusted text containing `{{...}}` stays
literal.

## Versions

Each prompt's name and version are exported (`promptMeta`, `promptStamp` in
`src/prompts/index.ts`), so a run or a comment can say which wording produced
it, for example `review@2`. Stamping that into run records and comment footers
is a follow-up.

## Changing a prompt

1. Edit the Markdown file (or the partial), and bump `version` in every prompt
   whose rendered text changes.
2. Run the prompt tests: `node --test --experimental-transform-types test/prompts.test.ts`.
   The snapshot test fails and tells you the prompt changed.
3. Regenerate the snapshots:
   `UPDATE_PROMPT_SNAPSHOTS=1 node --test --experimental-transform-types test/prompts.test.ts`.
   This refuses to overwrite a snapshot whose version did not move.
4. Review the snapshot diff under `test/fixtures/prompts/` as part of the pull
   request: it shows exactly what the model will now read.
5. If you changed `build.md`, change the prompt in `sandbox/entrypoint.sh` to
   match, or the equivalence test fails.

To add a prompt, create the file, add its name to `PROMPT_NAMES` in
`src/prompts/index.ts` and sample variables to the prompt tests, then render
it with `renderPrompt('<name>', { ... })`.
