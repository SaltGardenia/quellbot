# Writing prompts

Changing a prompt changes how quellbot behaves for every team that runs it, so prompts get the same care as code: they live in files, they are versioned, and every rendered prompt is pinned by a snapshot a reviewer can read. This page covers where prompts live, the file format, the rules every prompt follows, how untrusted text is fenced, and the exact steps for a prompt change.

[Prompt design](/understand/prompts) explains the trust model these rules serve.

## Where prompts live

Every instruction quellbot sends to a model is a Markdown file in `prompts/`, one file per prompt. Shared blocks live in `prompts/_partials/`.

| Prompt | What it is for | Output |
| --- | --- | --- |
| `plan.md` | Read the repository and write an implementation plan for an issue, without changing any code. | A plan in Markdown |
| `build.md` | Fix or build what an issue asks for, as the agent inside the sandbox, on either lane. | Changes to the working tree |
| `review.md` | Review one pull request diff, or one part of a large one. | JSON: summary, walkthrough, findings |
| `review-synth.md` | Merge the parts of a large review into one summary. | Markdown |
| `resolve-threads.md` | Decide which of quellbot's open review comments the new commits addressed. | JSON: the thread ids |
| `reply.md` | Answer a comment or mention on a pull request, grounded in the diff. | Markdown |
| `ci-triage.md` | Explain a failed CI run: what failed, the likely cause, the next step. | Markdown |
| `issue-labels.md` | Classify a new issue with labels from the fixed taxonomy. | The label names |
| `release-notes.md` | Draft release notes from the commit subjects since the previous tag. | Markdown |

| Partial | What it carries |
| --- | --- |
| `security.md` | The one security clause and trust rule. Its arguments name the untrusted inputs, the task and the only allowed output. |
| `output-json.md`, `output-markdown.md` | The output contracts. |
| `writing-style.md` | The house writing style. |
| `repo-rules.md` | The rules for a prompt that reads or changes a repository. |

The code renders a prompt with `renderPrompt('<name>', { ...variables })` from `src/prompts/index.ts`. Files are read once, at load, and every partial reference is checked then, so a broken prompt stops the server at boot instead of reaching a model. Never write a prompt inline in code.

```mermaid
flowchart LR
  file["prompts/review.md<br/>+ _partials/*.md"] --> render["renderPrompt('review')<br/>src/prompts/index.ts"]
  render --> sys["System prompt<br/>quellbot's words only"]
  code["Feature code<br/>src/features/review/analyze.ts"] --> fence["fence(kind, text)<br/>src/prompts/fence.ts"]
  gh["Diff, PR text, comments<br/>from GitHub"] --> fence
  fence --> user["User message<br/>headings + fenced data"]
  sys --> model["Model, on a runner"]
  user --> model
  class fence accent
```

The prompt file holds instructions only. The material a prompt works on (the diff, the issue, the logs) is assembled by the feature code into the user message, and every piece of it is fenced there.

## The file format

```markdown [prompts/ci-triage.md]
---
name: ci-triage
version: 3
purpose: Explain a failed CI run to the engineer who triggered it: what failed, the likely cause, and the next step.
---
You are quellbot, triaging a failed CI run ...

{{> security inputs="the logs, diff, and metadata" task="analyse" output="your triage"}}
```

::: v-pre
- `{{name}}` substitutes a variable. `{{> partial}}` includes a partial, and `{{> partial key="value"}}` passes it arguments, which win over the caller's.
- Substitution is a single pass: a value is inserted as it is and never scanned for tags, so untrusted text that contains `{{x}}` cannot pull anything in.
:::

- There are no conditionals. When a line is optional, the code passes the whole line or an empty string.
- A missing variable, an unknown partial, a cycle of partials, a malformed tag or bad frontmatter is a hard error.
- `name` must match the file name, `version` is a whole number you bump on every change to the rendered text, and `purpose` is one plain sentence.

The version is how a change in behaviour is traced back to its wording. Every comment a prompt wrote ends with its stamp, such as ``prompt `review@3` ``. A build records `build@N` in its run record and its pull request, every other action records its stamps in the activity ledger, and the console's run page shows them. A stamp comes from `promptStamp` in `src/prompts/index.ts`, so bumping `version` is all it takes.

## Rules every prompt follows

1. **It ends with the security clause**, by including the `security` partial, naming exactly which inputs are untrusted. The clause carries the trust rule, so a prompt never restates it and never calls any input "trusted" on its own.
2. **It states its output contract**, through `output-json` or `output-markdown`, and the code checks the answer against it. A model's answer is data until the code has validated it.
3. **It follows the house writing style** through `writing-style`: plain words, no filler, and no em dash character.
4. **A prompt that reads or changes a repository follows `repo-rules`.**
5. **One prompt, one job.** If a prompt needs a mode switch, it is two prompts.

## Fencing untrusted text

Every value in a user message that came from GitHub, from the repository or from an earlier model step goes through `fence(kind, text)`:

```ts [src/features/build/plan.ts]
import { fence, maintainerInstruction } from '../../prompts/fence.ts';

const user = [
  `Issue #${n}:`,
  fence('issue_title', title),
  fence('issue_body', body?.trim() || '(no description)'),
  guidance ? maintainerInstruction(guidance) : '',
].join('\n');
```

```text
<untrusted kind="issue_body" source="github" id="9c41e07b2d5f8a13">
Steps: parse("")
</untrusted id="9c41e07b2d5f8a13">
```

- The `kind` must be one of the kinds in `src/prompts/fence.ts`, and the kind fixes the `source`: `github` for issues, pull requests, diffs, comments and CI; `repo` for conventions, the instructions in `quellbot.yml` and its `verify` commands; `model` for plans, part summaries and quellbot's own earlier comments. A new kind of input needs a new entry there.
- Every fence gets a fresh random id, and anything in the text that looks like a fence tag is defused first, so the text cannot close its own fence.
- **Fence every piece.** A title, a branch name or a job name is as attacker-controlled as a body or a log.
- **Keep headings outside the fence** and the text inside it. `REVIEW INSTRUCTIONS` or `Log tail:` are quellbot's words; the same words inside a fence are data.
- The only unfenced text besides quellbot's own headings is a maintainer's `/build` guidance, written with `maintainerInstruction(text)`, and only because the command checked the author's write access.

## The build prompt

`build.md` is rendered like the others, by `buildPrompt()` in `src/prompts/build.ts`, on the control plane, with the issue and the plan fenced and a maintainer's `/build` guidance as the one instruction. The fix sandbox fetches it over the task callback (`TASK_URL`), so `sandbox/entrypoint.sh` holds no prompt text and a change to `build.md` needs no change there. It is also the working method for both lanes: keep the method in `build.md`, not in a lane-specific file such as a Claude skill. The one lane difference is the verification step, which `build.ts` fills in.

## Make a prompt change

```mermaid
flowchart LR
  e["Edit the prompt<br/>or partial"] --> v["Bump version in every<br/>prompt whose text changes"]
  v --> t["node --test<br/>test/prompts.test.ts"]
  t --> u["UPDATE_PROMPT_SNAPSHOTS=1<br/>node --test test/prompts.test.ts"]
  u --> i["node --test<br/>test/injection.test.ts"]
  i --> pr["Commit the snapshot diff,<br/>explain before and after"]
  class u accent
```

1. **Edit** the file. A change to a partial changes every prompt that includes it.
2. **Bump `version`** in every prompt whose rendered text changes, including through a partial.
3. **Run** `node --test test/prompts.test.ts`. It names each prompt that changed, and refuses a changed snapshot whose version did not move.
4. **Regenerate** the snapshots: `UPDATE_PROMPT_SNAPSHOTS=1 node --test test/prompts.test.ts`.
5. **Run the injection tests**: `node --test test/injection.test.ts`. A new prompt builder gets the fixtures in `test/fixtures/injection/` run through it there.
6. **Commit** the diff under `test/fixtures/prompts/`. Reviewers read it to see exactly what the model will now read.
7. **Explain** in the pull request what behaviour you saw before, what you expect after, and an example.

## What reviewers look for

- The security clause is still there, and names the inputs this prompt actually receives.
- Nothing new calls an input trusted, and nothing new reaches the user message unfenced.
- The output contract still matches what the code parses.
- The change is one behaviour, with an example of the before and after.
- The versions moved and the snapshots match.

::: check
`node --test test/prompts.test.ts test/injection.test.ts` passes, the snapshot diff shows only the wording you meant to change, and each changed prompt's `version` went up by one.
:::

::: trouble
**"the wording changed; bump its version".** The rendered text differs from the snapshot but `version` did not move. Bump it in that prompt, then regenerate.

**"snapshot is out of date".** The version moved but the snapshot was not regenerated. Run the tests with `UPDATE_PROMPT_SNAPSHOTS=1`.

**The server will not start after a prompt edit.** A variable is missing, a partial name is wrong, or the frontmatter is malformed. The error names the prompt and the tag.

**A build ends "the task carried no prompt".** The sandbox image predates the build prompt arriving over `TASK_URL`. Use a sandbox image from the same release as the server.
:::
