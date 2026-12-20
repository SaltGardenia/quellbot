# Anthropic API key

An Anthropic API key is the simplest credential to connect and the most predictable to run on. It bills per token on your own Anthropic account, never expires on its own, and lets quellbot record the cost of every run in the console and hold work at a monthly cap you set.

This page covers when to choose a key over a subscription, creating one, connecting it, what quellbot does with it, and how to rotate and revoke it.

## When to choose it

| | Anthropic API key | [Claude subscription](/connect/claude-subscription) |
| --- | --- | --- |
| How you pay | Per token, on your Anthropic account | A flat monthly fee |
| What limits you | Your API rate limits and the spend limit you set with Anthropic | The plan's usage limits, shared with your own Claude use |
| quellbot's monthly cap | Applied: work is held once the account reaches it | Not applied |
| Cost per run in the console | Yes | No: a flat plan has no per-run price |
| Expires | Never, until you delete it | After about a year |
| Best for | Busy repositories, bursty work, teams that want spend visible per run | A small team with steady, moderate use |

Choose a key when the team relies on quellbot every day, when you want automation kept apart from anyone's personal plan, or when you want to see and cap what it costs.

## Create a key

1. Sign in to the [Anthropic Console](https://console.anthropic.com/) with the organisation that should pay.
2. Optional but recommended: create a **workspace** just for quellbot and give it a **spend limit**. That limit is the hard ceiling; quellbot's own monthly cap is a softer one on top.
3. Under **API keys**, create a key in that workspace, and name it after your quellbot server, for example `quellbot-prod`.
4. Copy the key. It starts with `sk-ant-api03-` and is shown only once.

The exact menu names in the Anthropic Console change from time to time; Anthropic's own documentation has the current steps.

## Connect it

You can use the connect CLI or paste the key in the console. Both run the same check and store it the same way.

```mermaid
flowchart TB
  K["sk-ant-api03-..."] --> V{"GET /v1/models<br/>at Anthropic"}
  V -- "200, or any<br/>other answer" --> E["encrypt with<br/>SECRET_KEY"]
  V -- "401" --> X["refused,<br/>nothing stored"]
  E --> S[("account<br/>credential")]
  S --> R["runner machine<br/>ANTHROPIC_API_KEY"]
```

### With the connect CLI

1. On **Connections, Claude**, press **Connect Claude** to get a command with a code, valid for 10 minutes.
2. Run it with the key in `ANTHROPIC_API_KEY` and your server's address in `--host`:

   ```sh
   ANTHROPIC_API_KEY=sk-ant-api03-... npx quellbot-connect claude ABCD-2345 --host https://quellbot.example.com
   ```

   ```text
   ┌  quellbot connect claude
   │
   ◇  connecting Claude (Anthropic) to quellbot.example.com
   │
   ◇  using the API key from $ANTHROPIC_API_KEY
   │
   ◇  saved claude_api_key credential to account @your-org
   │
   └  done.
   ```

The CLI checks `CLAUDE_CODE_OAUTH_TOKEN` before `ANTHROPIC_API_KEY`. If both are set in your shell, it sends the subscription token. Unset it for this command, or use the console.

### In the console

1. Open **Connections**, select the **Claude** tab, and open **Paste a token or API key instead**.
2. Set **Credential type** to **API key**.
3. Paste the key and press **Verify & save**.

### For the whole server

A server can carry one key for every account that has not connected its own. Set these where you set the server's other environment variables and restart it. See the [environment reference](/configure/environment).

```sh
MODEL_CREDENTIAL=sk-ant-api03-...
MODEL_CREDENTIAL_KIND=anthropic_api_key
```

## What quellbot does with it

**Checks it before saving,** with a request that lists models and costs no tokens:

| Anthropic answers | quellbot says | Saved? |
| --- | --- | --- |
| `200` | API key accepted by Anthropic. | Yes |
| `401` | Anthropic rejected this API key (401). | No |
| Anything else, such as `403`, `429` or a `5xx` | Key authenticated (Anthropic returned ...). | Yes |
| No answer | Could not reach Anthropic: ... | No |

A `401` is the only answer that refuses the key. A `403` or `429` means Anthropic knows the key but refused this request, for example because of the workspace's permissions, credit or rate limit. A `5xx` means Anthropic itself failed, and says nothing either way about the key. In every one of these cases the key is stored, and the detail tells you what to look at before the first run. If the detail names a `5xx`, press **Test connection** once Anthropic has recovered: the key has not been proven yet.

**Stores it encrypted.** The key is encrypted with AES-256-GCM under a key derived from your server's `SECRET_KEY` (`src/shared/crypto.ts`). The console shows only `anthropic_api_key`, its last four characters and **API key · metered**.

**Hands it to one run at a time.** For each plan, build, review, CI triage or reply on the Claude lane, the control plane decrypts the key and passes it to the runner machine as `ANTHROPIC_API_KEY`, the variable Claude Code reads. The machine exists for that run only.

**Lists your models.** The model picker shows every Claude model your key can use, fetched from Anthropic every few hours.

**Meters it.** Because a key is billed per token, every run's cost is recorded and shown under **Usage & budget**, and counts toward the account's monthly cap. Once the cap is reached, new work of every kind is held: builds say so on the issue, and reviews are skipped quietly. See [Budgets and alerts](/use/budgets).

A key does not rotate or expire, so there is no refresh cycle. It works until you delete it at Anthropic.

### What it never does

- Store the key in plain text, write it to a log, or show it back in the console.
- Send it anywhere except Anthropic and the runner machine doing your run.
- Fall back to running the model on the control plane when no runner is available.

## Rotate and revoke

**Rotate**, with no gap in service:

1. Create a new key at Anthropic.
2. Connect it, with the CLI or on **Connections, Claude**. It replaces the old one as soon as it is verified.
3. Delete the old key in the Anthropic Console. Runs already in flight finish on the key they started with, so wait for any running build to end first.

**Disconnect**: open **Paste a token or API key instead** on the Claude tab and press **Disconnect**. Runs on the Claude lane stop until a credential is connected again, unless the server sets `MODEL_CREDENTIAL`: then they fall back to that server-wide credential and carry on, billed to whoever owns it. To stop them too, connect a different credential, or have the operator remove `MODEL_CREDENTIAL`.

**Revoke**: delete the key in the Anthropic Console. This stops it everywhere at once, including any copy you may have missed. Do this straight away if you think a key has leaked.

::: check
1. **Connections, Claude** shows **Connected**, `anthropic_api_key` and **API key · metered**.
2. **Test connection** reads **API key accepted by Anthropic.**
3. Comment `/review` on a pull request in an enabled repository. The review arrives.
4. **Usage & budget** shows the review's cost within a minute or two.
:::

::: trouble
**"Anthropic rejected this API key (401)."** The key was deleted, mistyped, or is not an API key at all. Copy it again from the Anthropic Console; it starts with `sk-ant-api03-`.

**You pasted a subscription token as an API key (or the reverse).** A value starting `sk-ant-oat` is a subscription token: set **Credential type** to **Subscription token**. A value starting `sk-ant-api` is an API key: set it to **API key**. The wrong type is sent to Anthropic the wrong way and comes back as a `401`.

**The CLI saved `claude_oauth` instead of `claude_api_key`.** `CLAUDE_CODE_OAUTH_TOKEN` is set in your shell and wins over `ANTHROPIC_API_KEY`. Run `unset CLAUDE_CODE_OAUTH_TOKEN` and connect again.

**"Key authenticated (Anthropic returned 403)", then runs fail.** Anthropic knows the key but refuses to serve it: usually the workspace is out of credit, has reached its spend limit, or does not allow the model you picked. Check billing and limits in the Anthropic Console.

**Runs fail with "hit an Anthropic rate or usage limit".** Your organisation's rate limit was reached. Wait and re-trigger, or raise the limit with Anthropic.

**Reviews stopped with no comment.** The account reached its monthly cap, and reviews over the cap are skipped quietly. Check **Usage & budget**, and raise the cap or wait for the new month.

**Connections shows Connected, but runs say no model credential is available.** The server's `SECRET_KEY` changed since the key was saved, so it can no longer be decrypted. Put the old `SECRET_KEY` back, or connect the key again.
:::
