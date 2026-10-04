# 0009. Untrusted text is fenced, with a random id per fence

**Status:** Accepted

## Context

Every model call mixes quellbot's instructions with text from GitHub: an issue body, a diff, a CI log, a comment. Earlier prompts separated them with labels such as "ISSUE BODY:", and one passed the model's own earlier plan back in under a heading that called it trusted. A label is just text: an issue can print the same label, or a fake "SYSTEM:" block, and the model has no way to tell which is real.

## Decision

Every piece of untrusted text in a user message goes through one helper, `fence(kind, text)` in `src/prompts/fence.ts`:

```text
<untrusted kind="diff" source="github" id="9c41e07b2d5f8a13">
...
</untrusted id="9c41e07b2d5f8a13">
```

- The id is 16 random hex characters, new for every fence, so the text inside cannot know it, and a fence closes only on a tag with the same id.
- Anything in the text that looks like a fence tag is defused before wrapping.
- The `source` is fixed by the `kind` in code: `github` for anything anyone may have written, `repo` for repository conventions and `quellbot.yml` instructions, `model` for an earlier model step's output such as a plan.
- One security clause (`prompts/_partials/security.md`), included by every prompt, tells the model what a fence means.
- The only unfenced instruction besides the system prompt is a maintainer's `/build` guidance, labelled `Maintainer instruction`, because the command checked the author's write access.

## Consequences

- A forged closing tag, a fake heading or a fake maintainer message stays inside its fence. The red-team fixtures in `test/fixtures/injection/` prove it for every prompt builder.
- Repository config is guidance, never authority: a pull request can edit it on its branch.
- A plan is data the builder weighs, not an order.
- Fencing makes injection much less effective but cannot make it impossible, so it is one layer: the gate, the read-only clone token and the throwaway machine are the others.
- The build prompt is fenced on the control plane like every other prompt and fetched by the sandbox over its task callback, so the issue and the plan never travel in the sandbox's environment.

## Alternatives considered

- **Labels and headings.** Rejected: indistinguishable from the same labels written by an attacker.
- **A fixed delimiter.** Rejected: an attacker can print it.
- **Escaping or stripping suspicious phrases.** Rejected: an endless list, and it changes the text the model must review.
