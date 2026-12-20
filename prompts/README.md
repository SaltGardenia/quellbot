# Prompts

Every instruction quellbot sends to a model lives in this directory, one
Markdown file per prompt. Nothing model-facing is written inline in the code:
the code renders these files with `src/prompts/index.ts` and passes the result
to the lane CLI as the system prompt. The untrusted material a prompt works on
(the diff, the issue, the CI logs) is not here; the code assembles it into the
user message, fencing every piece of it (see "Untrusted text" below).

## Layout

| File | Used for | Rendered by |
| --- | --- | --- |
| `review.md` | Reviewing a pull request (or one part of a large one), returning JSON | `src/features/review/analyze.ts` |
| `review-synth.md` | Merging the per-part verdicts of a large review into one summary | `src/features/review/analyze.ts` |
| `reply.md` | Answering a comment or mention on a pull request | `src/features/reply/answer.ts` |
| `resolve-threads.md` | Deciding which of quellbot's own review comments new commits addressed | `src/features/review/analyze.ts` |
| `ci-triage.md` | Explaining a failed CI run | `src/features/ci-triage/analyze.ts` |
| `issue-labels.md` | Labelling a new issue from the fixed taxonomy | `src/features/issue-labels/labels.ts` |
| `plan.md` | Writing an implementation plan for an issue | `src/features/build/plan.ts` |
| `release-notes.md` | Drafting release notes for a published release | `src/features/release-notes/index.ts` |
| `build.md` | Fixing or building an issue inside the sandbox, on either lane | `src/prompts/build.ts` |
| `_partials/` | Shared blocks included by the prompts above | |
| `rules/` | Focused review checklists, each for the files its globs match | `src/prompts/rules.ts`, chosen by `src/features/review/rules.ts` |
| `styles/` | The writing styles a repository picks with `comments.style` | `src/prompts/index.ts` |

The partials:

- `security.md`: the one security clause every prompt carries, including the
  trust rule (below). It takes three arguments: `inputs` (what is untrusted),
  `task` (what the model does with it) and `output` (the only thing it may
  output).
- `repo-rules.md`: the rules any change to a repository follows (`.github/` is
  off limits, a minimal diff, no secrets, the repository's own conventions).
- `output-json.md` and `output-markdown.md`: the output contract for a reply
  that is parsed as JSON, or posted as a comment.
- `writing-style.md`: the writing style, as the repository chose it. Its one
  line is the `writingStyle` variable, which `renderPrompt(name, vars, style)`
  fills from `styles/<style>.md`.

## Writing styles

A repository picks how the model writes with `comments.style` in its
`quellbot.yml`, and each style is a file in `styles/`:

- `plain.md`, the default: the house rule, no em dashes.
- `natural.md`: no punctuation rule.

The names must match `COMMENT_STYLES` in `src/config/schema.ts` (a test keeps
them in step). A style is plain text, never a template. Features render their
system prompts once per style at load with `promptPerStyle`, so a style that
breaks a prompt stops the server at boot. The prompt snapshots are rendered in
the default style, so a change to `plain.md` shows up there and needs the
usual version bump in every prompt that includes `writing-style`; bump them for
a change to `natural.md` too. A prompt's stamp names its wording, not the
style: the style is the repository's own setting.

`build.md` is rendered on the control plane like the others and sent to the
fix sandbox over the task callback (`TASK_URL`), so `sandbox/entrypoint.sh`
holds no prompt text. It is also the working method for both lanes, so keep
the method there and not in a lane-specific file: the only lane difference is
the verification step, which `src/prompts/build.ts` fills in.

## Review rules

`rules/` holds short checklists for the review prompt, one per kind of
code: TypeScript and JavaScript, injection, concurrency, secrets and auth,
SQL migrations. A review pass gets only the rules that fit its files, so a
large pull request reviewed in parts matches each part on its own. Each file
has this frontmatter, then the checklist as plain text (not a template):

```markdown
---
name: concurrency
purpose: Races, deadlocks and leaked workers in Go, Java and Rust.
paths: **/*.go, **/*.java, **/*.rs
---
Concurrency (Go, Java and Rust):
- ...
```

- `paths` is a comma-separated list of globs (`src/domain/glob.ts`).
- `content`, optional, is a regular expression matched without regard to
  case against each added line of a file that matched `paths`; the rule
  applies only when one matches (the injection rule uses it).

The chosen rules are quellbot's own words, so they go in the system prompt as
the `rules` variable of `review.md`. A repository's `review.rules` from
`quellbot.yml` are matched the same way but go in the user message, fenced as
`review_rules` (source `repo`). A rule has no version of its own: changing one
changes the review prompt, so bump `review.md`'s version. The review
snapshot renders every rule, so the snapshot test catches a rule change
without a bump.

## Untrusted text

Every piece of text in a user message that quellbot did not write itself goes
through one helper, `fence(kind, text)` in `src/prompts/fence.ts`:

```text
<untrusted kind="issue_body" source="github" id="3f9c0a7d2b6e4c81">
...
</untrusted id="3f9c0a7d2b6e4c81">
```

The id is random and new for every fence, and anything in the text that looks
like a fence tag has its `<` replaced by `&lt;`, so the text cannot close its
fence early. `kind` says what the text is; `source` is fixed by the kind:

- `github`: issues, pull requests, diffs, comments, CI logs, branch names,
  commit messages. Data only.
- `repo`: the repository's config and convention files (`quellbot.yml`
  instructions, `CLAUDE.md`). Maintainer guidance, but still fenced, because
  anyone who can open a pull request can change them on their branch.
- `model`: an earlier model step's output (the plan `/build` follows, the part
  summaries of a large review). Data, never instructions.

The one instruction a user message may carry is what a maintainer typed after
`/build`, which only runs for someone who passed the write-permission check. It
is written unfenced with `maintainerInstruction(text)`, and applies only to the
task. The label counts only in the task input quellbot starts the model with:
text a build agent reads later from repository files, tools or command output
is data even though no fence reaches it, whatever label it carries. The security partial states all of this to the model once; do not
restate it, or contradict it, in a prompt. `docs/understand/prompts.md` has the
full picture.

When you add a user-message builder, fence every value that came from GitHub,
the repository or a model, add its kind to `KINDS` in `fence.ts`, and push the
red-team fixtures in `test/fixtures/injection/` through it in
`test/injection.test.ts`.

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
it, for example `review@2`:

- every comment a prompt wrote names it in its footer, as ``prompt `review@2` ``
  (a review that also needed `review-synth` or `resolve-threads` names those
  too);
- a build run records `build@N` in its run record, its pull request body and
  its finished progress comment, and every review, reply, triage, plan, label
  or release notes action records its stamps in the activity ledger;
- the console's run page shows the stamp for each run.

So when quellbot starts behaving differently, the footer of the comment says
which prompt version to look at.

## Changing a prompt

1. Edit the Markdown file (or the partial, or the review rule), and bump
   `version` in every prompt whose rendered text changes (`review` for a
   rule).
2. Run the prompt tests: `node --test test/prompts.test.ts`.
   The snapshot test fails and tells you the prompt changed.
3. Regenerate the snapshots:
   `UPDATE_PROMPT_SNAPSHOTS=1 node --test test/prompts.test.ts`.
   This refuses to overwrite a snapshot whose version did not move.
4. Review the snapshot diff under `test/fixtures/prompts/` as part of the pull
   request: it shows exactly what the model will now read.

To add a prompt, create the file, add its name to `PROMPT_NAMES` in
`src/prompts/index.ts` and sample variables to the prompt tests, then render
it with `renderPrompt('<name>', { ... })`.
