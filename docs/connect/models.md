# Models and effort

Each credential gives quellbot a choice of models, and Codex models take an effort setting that trades speed and cost for depth. This page covers which models are available for each credential, what quellbot uses for planning, building and reviewing by default, and how to change it for one repository or all of them.

## Choose a credential

Each account connects up to two credentials, one per lane, and each repository runs on one lane. Pick by how you want to pay and how much care you want to give it:

| | [Claude subscription](/connect/claude-subscription) | [Anthropic API key](/connect/anthropic-api-key) | [ChatGPT subscription](/connect/chatgpt-subscription) | [OpenAI API key](/connect/openai-api-key) |
| --- | --- | --- | --- | --- |
| Lane | Claude | Claude | Codex | Codex |
| You pay | Flat plan fee | Per token | Flat plan fee | Per token |
| Monthly cap in quellbot | Not applied | Applied | Not applied | Applied |
| Cost per run in the console | No | Yes | No | Yes |
| Lasts | About a year | Until deleted | Refreshed by quellbot; can be rejected | Until deleted |
| Connect with | `claude setup-token` via the [CLI](/connect/cli), or paste | CLI or paste | The [CLI](/connect/cli) only | CLI or paste |
| Upkeep | Reconnect yearly | None | Reconnect if OpenAI rejects it | None |

**Start with a subscription** if someone on the team already pays for one and use will be moderate: it costs nothing extra, but it shares that plan's usage limits and its terms decide whether automated use is allowed, so check your provider's current terms. **Use an API key** for daily, team-wide use: spend is per token, visible per run, and capped by quellbot and by your provider. All four are checked before they are saved and stored encrypted with the server's `SECRET_KEY`.

## Which models each lane offers

quellbot runs its work on one of two **lanes**: Claude (the Claude Code CLI) or Codex (the OpenAI Codex CLI). Each lane only ever uses a model from its own family, so switching a repository from one lane to the other never hands a Claude model to Codex or the reverse.

| Lane | Credentials | Models you can pick |
| --- | --- | --- |
| Claude | [Claude subscription](/connect/claude-subscription), [Anthropic API key](/connect/anthropic-api-key) | Every Claude model your credential can use, fetched live from Anthropic |
| Codex | [ChatGPT subscription](/connect/chatgpt-subscription), [OpenAI API key](/connect/openai-api-key) | A built-in list of current Codex models, plus OpenAI's live list when you connect an API key |

**Claude.** The model picker lists what Anthropic reports for your account's own credential, newest first, refreshed every few hours, so a new model shows up without upgrading quellbot. If your credential cannot load the list, the server's own credential is tried. If neither can, the picker shows a built-in list and says so under the field, including when Anthropic rejected the credential.

The built-in list, with Anthropic's prices per million tokens:

| Model | Id | Input | Output |
| --- | --- | --- | --- |
| Claude Opus 5.5 (the default) | `claude-opus-5-5` | $4 | $20 |
| Claude Sonnet 5.5 | `claude-sonnet-5-5` | $2 | $10 |
| Claude Haiku 5.5 | `claude-haiku-5-5` | $0.10, or $0.50 for prompts over 100,000 tokens | $0.50, or $2.50 |
| Claude Fable 5.2 | `claude-fable-5-2` | $8 | $40 |
| Claude Opus 5 | `claude-opus-5` | $5 | $25 |
| Claude Sonnet 5 | `claude-sonnet-5` | $2 | $10 |
| Claude Haiku 4.5 | `claude-haiku-4-5-20251001` | $1 | $5 |

A model you saved earlier keeps running after it leaves the list. Check [Anthropic's pricing page](https://platform.claude.com/docs/en/about-claude/pricing) for current prices.

**Codex.** A ChatGPT subscription cannot list OpenAI's models, so the picker starts from a built-in list of current Codex models: `gpt-6.3-astra`, `gpt-6.2-sol`, `gpt-6.1-terra` and `gpt-6-luna`. Your plan decides which of them you can run. With an OpenAI API key, quellbot adds every chat model your OpenAI organisation can use. The first choice, **Codex default (auto)**, lets Codex pick its own current default.

## How the model is chosen

For every plan, build, review, CI triage and reply, quellbot takes the first of these that is set:

1. **The repository's own model**, from **Repositories → Configure** in the console.
2. **The account default**, from **Connections → Model lane** (the same setting appears under **Repositories → Default model**).
3. **The deployment default**, from the server's environment variables below.
4. **The built-in default**: Claude Opus 5.5 on the Claude lane, and whatever Codex picks on the Codex lane.

The first choice in each list skips that level and moves to the next one, and names the model you get. For an account it reads **Platform default (Claude Opus 5.5)**, or **Codex default (auto)** on the Codex lane. For a repository it reads **Inherit account default** with the account's model, or **Platform default** when the account has not picked one.

::: warning The built-in Claude default changed
Up to v0.11.1 it was Claude Sonnet 5. It is now Claude Opus 5.5, which costs twice as much per token. Accounts and repositories that picked a model keep it. To keep Sonnet everywhere else, set `DEFAULT_MODEL_TIER=sonnet` on the server (Claude Sonnet 5.5), or `DEFAULT_MODEL=claude-sonnet-5` for the exact model you had. On an Anthropic API key, the per-run limit (`DEFAULT_PER_RUN_CAP_CENTS`, $1 unless you changed it) has not moved, so a long build can reach it sooner.
:::

For **plans and builds on the Claude lane**, one setting comes before all of these: [`run.modelTier`](/configure/quellbot-yml#run-modeltier) in the repository's `.github/quellbot.yml` on its default branch. `sonnet` or `opus` there picks that Claude model for the repository's plans and builds, whatever the console says, so a team can keep the choice in code review. Leave it out to use the order above. Reviews, replies, CI triage, labels and release notes always use the order above, and the Codex lane ignores `run.modelTier`, since it names a Claude size. See [The file and the console](/configure/quellbot-yml#the-file-and-the-console).

All the model names quellbot knows about live in one file, `src/lanes/model-catalog.ts`. If you run a fork and want a different built-in list or default, that is the only file to change.

The console only saves a model it can recognise: one from the lane's list, or a newer id of the same shape, so a model released after your quellbot version still works. A Claude id starts with `claude-` and uses lower-case letters, digits, dots and hyphens; a Codex id uses letters, digits, dots, hyphens, underscores and colons. An effort must be one of the levels below. Anything else, such as a Codex model on the Claude lane or a value with spaces or quotes, is refused with a message saying why, and nothing on that form is saved.

## Set the default for a whole deployment

Set these on the quellbot server, wherever you set its other environment variables, then restart it. They apply to every account and repository that has not picked a model of its own.

| Variable | Lane | What it does | Default |
| --- | --- | --- | --- |
| `DEFAULT_MODEL_TIER` | Claude | `opus` or `sonnet`. Picks the Claude model by size: opus (Claude Opus 5.5) is larger, slower and more expensive than sonnet (Claude Sonnet 5.5). | `opus` |
| `DEFAULT_MODEL` | Claude | An exact Claude model id, such as `claude-opus-5-5`. Wins over `DEFAULT_MODEL_TIER`. | not set |
| `DEFAULT_MODEL_CODEX` | Codex | An exact Codex model id, such as `gpt-6.2-sol`. | not set, so Codex picks |
| `DEFAULT_EFFORT_CODEX` | Codex | The reasoning effort, one of the levels below. An unknown value is ignored. | `medium` |

For example, to run every repository on the smaller, cheaper Claude model:

```sh
DEFAULT_MODEL_TIER=sonnet
```

## Set the model for one repository

1. Open the console and go to **Repositories**.
2. Select **Configure** on the repository.
3. Pick the **lane**, then the **model** for that lane. On the Codex lane, pick the **effort** too.
4. Select **Save**.

The repository keeps these settings when the account default changes. To follow the account again, set the model back to the first choice in the list.

## Effort levels

Effort is how long Codex may think before it answers. Claude has no effort setting, so the control only appears on the Codex lane.

| Level | Use it for | Time limit per call |
| --- | --- | --- |
| `low` | Quick reviews and replies on small changes | 3 minutes |
| `medium` | Everyday work; the default | 10 minutes |
| `high` | Harder bugs and larger pull requests | none, up to a 60 minute safety stop |
| `xhigh`, `max`, `ultra` | The hardest problems, when time and cost matter less | none, up to a 60 minute safety stop |

The top levels depend on the model. If a model does not support the level you picked, Codex uses the nearest level it does support. The effort resolves the same way as the model: repository, then account, then `DEFAULT_EFFORT_CODEX`, then `medium`.

::: check
Open **Repositories** in the console. Each repository shows the model it will run with. Trigger a review on a pull request: the footer of the review comment names the model it used.
:::

::: trouble
**The Claude picker says it shows the built-in list.** The note under it gives the reason: no Claude credential is connected, Anthropic could not be reached, or Anthropic rejected the credential. Connect or reconnect it under **Connections**, then reload the page.

**The Codex picker has no live models.** Only an OpenAI API key can list OpenAI's models. A ChatGPT subscription uses the built-in list, which names the current Codex models.

**A run fails because the model is unknown.** The model saved for the repository or account is no longer offered by the provider. Pick a current model under **Repositories → Configure**, or clear it so the account or deployment default applies.

**A build runs on a different Claude model than the one picked in the console.** The repository's `quellbot.yml` sets `run.modelTier`, which wins for plans and builds. Remove it from the file on the default branch to use the console's model.

**`DEFAULT_MODEL_CODEX` or `DEFAULT_EFFORT_CODEX` has no effect.** The account or repository has its own choice, which wins. Set it back to the first choice in the list. Check that the server was restarted after the variable changed, and that the effort is spelled exactly as in the table above.
:::
