# OpenAI API key

An OpenAI API key runs the Codex CLI and bills per token on your own OpenAI account. It is the steady way to use the Codex lane: a static key with no sign-in to expire and no refresh chain to look after, a model picker that lists every model your organisation can use, and a cost for every run in the console.

This page covers when to choose a key over a ChatGPT subscription, creating one, connecting it, what quellbot does with it, and how to rotate and revoke it.

## When to choose it

| | OpenAI API key | [ChatGPT subscription](/connect/chatgpt-subscription) |
| --- | --- | --- |
| How you pay | Per token, on your OpenAI account | A flat monthly fee |
| What limits you | Your API rate limits and the spend limit you set with OpenAI | The plan's Codex usage limits, shared with your own use |
| quellbot's monthly cap | Applied: work is held once the account reaches it | Not applied |
| Cost per run in the console | Yes | No |
| Can be rejected and need reconnecting | Only when it expires or is deleted | Yes, if its refresh chain is spent or revoked |
| Model picker | Built-in list plus your organisation's live list | Built-in list only |
| Best for | Daily use, automation kept apart from personal plans, visible spend | A team already paying for ChatGPT, moderate use |

## Create a key

1. Sign in to the [OpenAI platform](https://platform.openai.com/) with the organisation that should pay.
2. Optional but recommended: create a **project** just for quellbot, and set a monthly **budget** on it. Check what the budget does when it is reached: a budget that only sends an alert lets requests continue, so it is not a ceiling. Only a limit that stops requests is a hard ceiling. quellbot's own monthly cap is a soft one on top.
3. Under **API keys**, create a secret key in that project. Name it after your quellbot server, for example `quellbot-prod`.
4. Copy the key. It starts with `sk-` (project keys start with `sk-proj-`) and is shown only once.

If you create a **restricted** key, it must allow at least listing models (quellbot uses that to check the key) and the model requests Codex makes. When in doubt, give the key full permissions inside a project that holds nothing else.

The exact menu names on the OpenAI platform change from time to time; OpenAI's own documentation has the current steps.

## Connect it

You can use the connect CLI or paste the key in the console. Both run the same check and store it the same way.

```mermaid
flowchart TB
  K["sk-..."] --> V{"GET /v1/models<br/>at OpenAI"}
  V -- "200, 429, or any<br/>other answer" --> E["encrypt with<br/>SECRET_KEY"]
  V -- "401" --> X["refused,<br/>nothing stored"]
  E --> S[("account Codex<br/>credential")]
  S --> R["runner machine<br/>codex login --with-api-key"]
```

### With the connect CLI

1. On **Connections, Codex**, press **Connect Codex** to get a command with a code, valid for 10 minutes.
2. Run it with the key in `OPENAI_API_KEY` and your server's address in `--host`:

   ```sh
   OPENAI_API_KEY=sk-proj-... npx quellbot-connect codex ABCD-2345 --host https://quellbot.example.com
   ```

   ```text
   ┌  quellbot connect codex
   │
   ◇  connecting Codex (OpenAI) to quellbot.example.com
   │
   ◇  using the OpenAI API key from $OPENAI_API_KEY
   │
   ◇  saved codex_api_key credential to account @your-org
   │
   └  done.
   ```

When `OPENAI_API_KEY` is set, the CLI always sends it and skips the ChatGPT sign-in. If you meant to connect a subscription and it says *using the OpenAI API key*, run `unset OPENAI_API_KEY` and connect again.

The Codex CLI does not need to be installed for this path.

### In the console

1. Open **Connections**, select the **Codex** tab, and open **Use an OpenAI API key instead**.
2. Paste the key and press **Verify & save**.

Pasting is fine for a key, because a key is a plain secret with nothing to expire. It is not how to connect a ChatGPT subscription: that one only connects through the CLI.

There is no server-wide fallback for the Codex lane. Each account connects its own Codex credential.

## What quellbot does with it

**Checks it before saving,** with a request that lists models and costs no tokens:

| OpenAI answers | quellbot says | Saved? |
| --- | --- | --- |
| `200` | API key accepted by OpenAI. | Yes |
| `401` | OpenAI rejected this API key (401). | No |
| `429` | Key authenticated, but OpenAI is rate-limiting (429). | Yes |
| Anything else, such as `403` or a `5xx` | Key authenticated (OpenAI returned ...). | Yes |
| No answer | Could not reach OpenAI: ... | No |

A `401` is the only answer that refuses the key. A `429` means the key is real but the organisation is rate limited or out of quota right now. A `403` usually means a restricted key without permission to list models. A `5xx` means OpenAI itself failed, and says nothing either way about the key. In every one of these cases the key is stored, and the detail tells you what to fix before the first run. If the detail names a `5xx`, press **Test connection** once OpenAI has recovered: the key has not been proven yet.

**Stores it encrypted.** The key is encrypted with AES-256-GCM under a key derived from your server's `SECRET_KEY` (`src/shared/crypto.ts`). The console shows only `openai_api_key` and its last four characters.

**Hands it to one run at a time.** For each plan, build, review, CI triage or reply on the Codex lane, the control plane decrypts the key and passes it to the runner machine, which signs Codex in with `codex login --with-api-key`. The key is piped to Codex on standard input, never put on a command line. The machine exists for that run only.

**Lists your models.** With a key, the Codex model picker adds every chat model your organisation can use, fetched live from OpenAI, to the built-in list. See [Models and effort](/connect/models).

**Meters it.** Every run's cost is recorded and shown under **Usage & budget**, and counts toward the account's monthly cap. Once the cap is reached, new work of every kind that runs on a metered credential, this key included, is held. Work on a lane that uses a subscription is not held by the cap, so an account with this key and a Claude subscription keeps working on the Claude lane. See [Budgets and alerts](/use/budgets).

A key does not rotate, so none of the ChatGPT refresh machinery applies to it. It can still expire: OpenAI lets a key carry an expiry date, and an organisation can enforce a maximum key lifetime. Once it expires, OpenAI answers `401` and Codex runs fail until you connect a new key, so note the date when you create it.

### What it never does

- Store the key in plain text, write it to a log, or show it back in the console.
- Send it anywhere except OpenAI and the runner machine doing your run.
- Change or read your own Codex login on your machine.
- Fall back to the Claude lane, or to running the model on the control plane.

## Rotate and revoke

**Rotate**, with no gap in service:

1. Create a new key on the OpenAI platform.
2. Connect it, with the CLI or on **Connections, Codex**. It replaces the old one as soon as it is verified.
3. Revoke the old key on the OpenAI platform, once any running build has finished.

**Disconnect**: open **Use an OpenAI API key instead** on the Codex tab and press **Disconnect**. Runs on the Codex lane stop until a credential is connected again.

**Revoke**: delete the key on the OpenAI platform. This stops it everywhere at once. Do it straight away if you think a key has leaked.

::: check
1. **Connections, Codex** shows **Connected** and `openai_api_key`.
2. **Test connection** reads **API key accepted by OpenAI.**
3. Under **Model lane**, the Codex model list includes models from your organisation beyond the built-in ones.
4. Set a test repository to the Codex lane and comment `/review` on a pull request. The review arrives, and **Usage & budget** shows its cost.
:::

::: trouble
**"OpenAI rejected this API key (401)."** The key was revoked, mistyped, or is not an OpenAI API key. Copy it again from the OpenAI platform. An Anthropic key or a ChatGPT `auth.json` pasted here is rejected the same way: a ChatGPT subscription connects only through the [CLI](/connect/chatgpt-subscription#connect-it).

**"Key authenticated, but OpenAI is rate-limiting (429)."** The key is fine; the organisation is over its rate limit or out of credit. Check billing and limits on the OpenAI platform before the first run.

**"Key authenticated (OpenAI returned 403)", and the model list shows only built-in models.** The key is restricted and cannot list models. Give it that permission, or use an unrestricted key in a dedicated project.

**The CLI started a ChatGPT sign-in instead of using your key.** `OPENAI_API_KEY` was not set in the shell that ran the command. Put it on the same line as the command, as in the example above.

**Runs fail because the model is unknown.** The model saved for the repository or account is not available to your organisation. Pick another under **Repositories, Configure**, or choose **Codex default (auto)**.

**Reviews stopped with no comment.** The account reached its monthly cap. Check **Usage & budget**, and raise the cap or wait for the new month.

**Connections shows Connected, but runs say no Codex account is connected.** The server's `SECRET_KEY` changed since the key was saved, so it can no longer be decrypted. Put the old `SECRET_KEY` back, or connect the key again.
:::
