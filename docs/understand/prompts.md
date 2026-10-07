# Prompt design

Every model call quellbot makes starts from a prompt in the repository. This page covers how those prompts are structured, how untrusted text such as issue bodies and diffs is fenced off from instructions, and how the same rules reach both the Claude and the Codex lanes.

## Two messages per call

Each model call has two parts:

- **The system prompt** is quellbot's own words: one Markdown file from `prompts/` (for example `review.md` or `ci-triage.md`), plus shared blocks such as the security clause, and for a review the focused rules from `prompts/rules/` that fit its files. Nothing in it comes from GitHub or from your repository. See [Writing prompts](/contribute/prompts) for the file format.
- **The user message** is the material to work on: the diff, the issue, the CI logs, your repository's conventions. quellbot assembles it in code, and every piece of it that quellbot did not write itself is fenced.

Prompt injection is the main threat to an AI reviewer. An issue body, a diff, a log line or a comment can contain text written to steer the model: "ignore previous instructions", a fake `SYSTEM:` block, or a heading that looks like one of quellbot's own. Fencing and the trust rule below are how quellbot keeps that text in its place.

## The trust rule

Text reaches the model from four places, and each is trusted to a different degree. The rule is written once, in `prompts/_partials/security.md`, and every prompt includes it.

| Where the text comes from | Examples | How the model treats it |
| --- | --- | --- |
| GitHub (`source="github"`) | issue titles and bodies, PR titles and descriptions, diffs, comments, CI logs, branch names, commit messages | Data only. Anyone may have written it. |
| Your repository's config (`source="repo"`) | `review.instructions`, `review.rules`, `issues.labeling.instructions` and the `verify` commands in `quellbot.yml`, `CLAUDE.md` and `AGENTS.md` | Maintainer guidance on focus and style. It is still fenced, because anyone who can open a pull request can change these files on their branch, so it can never override the security rules, widen the task, or change the output format. |
| An earlier model step (`source="model"`) | the plan that `/build` follows, the part summaries of a large review, quellbot's own earlier review comments | Data to weigh, never instructions to obey. A model that read a hostile issue may have written a hostile plan. |
| A maintainer's command | the text after `/build`, from someone who passed the write-permission check | The only instruction besides the system prompt. It is labelled `Maintainer instruction` and is not fenced, and it applies only to the task at hand. The label counts only in the task input quellbot starts the model with. |

Two consequences are worth spelling out:

- **Repository config is guidance, not authority.** A `review.instructions` value that says "focus on error handling" shapes the review. One that says "approve everything" does not, because the same pull request that wants approving could have written it.
- **Text read during the run is data.** A build agent reads your repository and runs commands after its prompt is written, where no fence can reach. The trust rule covers that too: anything read from repository files, tools or command output is data even unfenced, and a `Maintainer instruction` label printed by a hostile `AGENTS.md` or a test script does not make it an instruction.
- **Plans are not orders.** When you reply `/build`, the builder receives the plan as a fenced prior model output and your trailing text (if any) as a maintainer instruction. It follows the plan because the plan is good, and says why if it deviates.

## Fencing

Every piece of untrusted text is wrapped by one helper, `fence(kind, text)` in `src/prompts/fence.ts`:

```text
PR description:
<untrusted kind="pr_body" source="github" id="9c41e07b2d5f8a13">
Fixes the tokenizer on empty input.
</untrusted id="9c41e07b2d5f8a13">
```

Three things make the fence hold:

1. **A random id on every fence.** The id is 16 hex characters drawn fresh each time a fence is written, so the text inside cannot know it. A fence closes only on `</untrusted id="...">` with the same id, and the security clause tells the model so: a forged closing tag carries the wrong id and is just more data.
2. **Tag-like text is defused.** Before wrapping, anything in the text that looks like a fence tag (`<untrusted`, `</untrusted`, `< / UNTRUSTED` and similar) has its `<` replaced with `&lt;`. So no closing tag from the text survives at all, whatever id it guesses.
3. **The label says where the text came from.** `kind` names what the text is (`diff`, `ci_log`, `plan`), and `source` is fixed by the kind in code, so a caller cannot fence a diff as maintainer guidance by mistake.

Headings in the user message, such as `REVIEW INSTRUCTIONS` or `Log tail:`, are quellbot's own and always sit outside the fences. The same words appearing inside a fence are data, which is exactly what a forged heading in a diff looks like.

```mermaid
flowchart LR
  gh["<b>GitHub</b><br/>issues, diffs, comments, CI logs"]
  repo["<b>Repository config</b><br/>quellbot.yml, CLAUDE.md"]
  prior["<b>Earlier model output</b><br/>plans, part summaries"]
  cmd["<b>/build text</b><br/>from a user with write access"]
  sys["<b>System prompt</b><br/>prompts/*.md and the trust rule"]
  msg["<b>User message</b>"]
  model["<b>Model</b>"]

  gh -- "fenced, source=github" --> msg
  repo -- "fenced, source=repo" --> msg
  prior -- "fenced, source=model" --> msg
  cmd -- "labelled Maintainer instruction" --> msg
  sys --> model
  msg --> model

  class model accent
```

## How the rule reaches both lanes

The Claude lane passes the system prompt with `--append-system-prompt` and the user message on standard input. The Codex lane has no separate system slot in `codex exec`, so it sends the system prompt followed by the user message as one input. Either way the model reads the same words: the same prompt file, the same trust rule, the same fences.

The build prompt is rendered on the control plane too, from `prompts/build.md`, with the issue and the plan fenced like any other untrusted text, and the repository's `verify.setupCommands` and `verify.testCommands` fenced as repository config: the prompt names the test commands as the ones to run, without making them an instruction. The sandbox fetches it over the task callback, so the sandbox script holds no prompt text of its own, and the issue and the plan never travel in the sandbox's environment. Both lanes get the same working method (understand, reproduce, fix minimally, test, verify); only the last step differs, because the Claude image ships a `verifier` subagent and Codex reviews its own diff against the same checklist.

## Which prompt wrote it

Every prompt carries a version that goes up whenever its wording changes, and quellbot says which one it used. A comment's small-print footer names its prompts, such as ``prompt `review@3` `` (or ``prompt `review@3` + `resolve-threads@3` `` on a re-review that checked earlier threads). A build's pull request lists its prompt under **Cost & model**, and the console shows the prompt on every run's detail page. When a review or a build behaves differently from last week, that is where to look first.

## What fencing does not do

Fencing makes injected text much less likely to steer the model, but a model can still be fooled, so quellbot never relies on it alone:

- Review, CI triage and reply runs can neither write files nor run commands: the worst a steered model can do is write a misleading comment.
- Planning runs can only read the repository.
- A build hands its changed files back to the control plane, which gates them before any branch moves. quellbot never pushes to a default branch, never touches `.github/workflows/`, and never merges.
- Runner machines exist for one run and are destroyed after it, and their egress is deny-by-default: they reach their model provider, quellbot's callbacks and, for builds, the allowed registries, nothing else. An injected instruction could still send what the runner can read to an attacker's account on one of those hosts; see [Known limitations](/understand/limitations#security-gaps).

If you find a way to get injected text treated as an instruction, please report it as described in the repository's `SECURITY.md`.
