# Claude subscription

If your team already pays for a Claude plan that includes Claude Code, quellbot can run Claude Code on that subscription instead of an API key. You mint one long-lived token with `claude setup-token` on a machine where you use Claude, hand it to your quellbot server with one command, and every plan, build, review and reply on the Claude lane runs on it.

This page covers when a subscription is the right choice, connecting it step by step, what quellbot does with the token, and how to rotate and revoke it.

## When to choose it

| | Claude subscription | [Anthropic API key](/connect/anthropic-api-key) |
| --- | --- | --- |
| How you pay | A flat monthly fee you already pay | Per token, on your Anthropic account |
| What limits you | The plan's usage limits, shared with your own Claude use | Your API rate limits and the spend limit you set with Anthropic |
| quellbot's monthly cap | Not applied: quellbot cannot see what a flat plan costs | Applied to every run (see [Budgets and alerts](/use/budgets)) |
| Credential | An `sk-ant-oat01-...` token, valid for about a year | An `sk-ant-api03-...` key, valid until you delete it |
| Best for | A small team with steady, moderate use | Heavy or bursty use, or when you want per-run cost in the console |

A subscription is the cheaper start if someone on the team already has one. Its usage limits are shared with that person's own Claude and Claude Code use, so a busy week of builds can leave them rate limited, and the reverse. When that starts to hurt, switch to an API key: nothing else changes.

::: warning Check your provider's terms
Whether a personal or team subscription may be used to drive an automated tool like quellbot is decided by Anthropic's terms for your plan, and those terms change. Read Anthropic's current terms for your plan before connecting a subscription. If in doubt, use an [Anthropic API key](/connect/anthropic-api-key), which is made for this.
:::

## Before you start

- A quellbot server you can reach over HTTPS, with its console at `https://<your-server>/app`. See [Deploy](/deploy/fly).
- A runner connected under **Connections**, since the model only ever runs there.
- On your own machine: Node.js 18 or later, and the Claude Code CLI signed in to the subscription you want to use. Install it with `npm i -g @anthropic-ai/claude-code` if you do not have it.

## Connect it

```mermaid
sequenceDiagram
  autonumber
  actor You
  participant CP as Your quellbot<br/>server
  participant CLI as quellbot-connect<br/>(your machine)
  participant CC as claude<br/>setup-token
  participant A as Anthropic

  You->>CP: Connections, Connect Claude
  CP-->>You: command with a code (10 min)
  You->>CLI: run it
  CLI->>CC: start
  CC->>A: browser sign-in
  You->>A: approve
  A-->>CC: sk-ant-oat01 token
  CC-->>CLI: token (read from its output)
  CLI->>CP: POST /api/connect, code + token
  CP->>A: 1-token test call
  A-->>CP: 200
  CP->>CP: encrypt with SECRET_KEY, store
  CP-->>CLI: saved to @account
```

1. **Get a connect code.** Open the console, go to **Connections**, select the **Claude** tab and press **Connect Claude**. The page shows a command like this, valid for 10 minutes:

   ```sh
   npx quellbot-connect claude ABCD-2345 --host https://quellbot.example.com
   ```

2. **Run it on the machine where you use Claude.** `--host` is your server's address, filled in by the console, and the only place the token is sent. The CLI refuses to run without it. To give it yourself instead, set it once for your shell:

   ```sh
   export QUELLBOT_HOST=https://quellbot.example.com
   npx quellbot-connect claude ABCD-2345
   ```

3. **Approve in the browser.** The CLI runs `claude setup-token` for you and opens the sign-in page it prints. Approve it with the Claude account whose subscription quellbot should use. The CLI reads the token from Claude Code's output, so there is nothing to copy.

   ```text
   ┌  quellbot connect claude
   │
   ◇  connecting Claude (Anthropic) to quellbot.example.com
   │
   ●  creating a Claude subscription token. approve in your browser when
   │  Claude Code opens it.
   │
   │  $ claude setup-token
   │
   │  » opened https://claude.ai/... in browser (paste manually if it didn't open)
   ◇  authorized
   │
   ◇  saved claude_oauth credential to account @your-org
   │
   └  done.
   ```

4. **Back in the console**, reload **Connections**. The Claude tab shows **Connected**, the kind `claude_oauth_token`, the last four characters of the token, and **Subscription · flat rate**.

5. **Pick the lane.** Under **Model lane**, set the default lane to **Claude** if it is not already, or set the lane per repository under **Repositories, Configure**. See [Models and effort](/connect/models).

### Other ways to connect

**You already have a token.** If `CLAUDE_CODE_OAUTH_TOKEN` is set in your shell, the CLI sends that instead of running `claude setup-token`:

```sh
CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-... npx quellbot-connect claude ABCD-2345 --host https://quellbot.example.com
```

**Claude Code is not installed on this machine.** The CLI says so and asks you to paste a token instead. Run `claude setup-token` on any machine that has Claude Code, and paste the `sk-ant-oat01-...` value at the prompt.

**Paste it in the console.** On **Connections, Claude**, open **Paste a token or API key instead**, choose **Subscription token (recommended)**, paste the `sk-ant-oat01-...` value, and press **Verify & save**. It goes through the same check and storage as the CLI.

**One token for the whole server.** A server can also carry one Claude credential for every account that has not connected its own, through two environment variables. See the [environment reference](/configure/environment).

```sh
MODEL_CREDENTIAL=sk-ant-oat01-...
MODEL_CREDENTIAL_KIND=claude_oauth_token
```

## What quellbot does with it

**Checks it before saving.** quellbot sends one test message to Anthropic with the token: a single-token reply, sent the way Claude Code sends it. The answer decides what happens next:

| Anthropic answers | quellbot says | Saved? |
| --- | --- | --- |
| `200` | Subscription token accepted by Anthropic. | Yes |
| `401` | Anthropic rejected this token (401). Re-run `claude setup-token`. | No |
| `403` | Token accepted but request was forbidden (403), usage or plan limits. | Yes: the token is real, the plan is the limit |
| Anything else | Token authenticated (Anthropic returned ...). | Yes |
| No answer | Could not reach Anthropic: ... | No |

Only a `401` refuses the token. Any other answer stores it, and the detail tells you what to look at. A `403` or `429` means Anthropic knows the token but refused this request, for example because of the plan's usage limits. A `5xx` means Anthropic itself failed and proves nothing about the token, so press **Test connection** once Anthropic has recovered.

**Stores it encrypted.** The token is encrypted with AES-256-GCM under a key derived from your server's `SECRET_KEY` before it touches the database (`src/shared/crypto.ts`). The console only ever shows its kind and last four characters. Only the control plane holds `SECRET_KEY`, so only it can decrypt.

**Hands it to one run at a time.** When a plan, build, review, CI triage or reply runs on the Claude lane, the control plane decrypts the token and passes it to the runner machine as `CLAUDE_CODE_OAUTH_TOKEN`, the variable Claude Code reads. The machine exists for that run only and is destroyed when it ends.

**Lists your models.** The console asks Anthropic which Claude models the token can use, every few hours, to fill the model picker.

**Does not meter it.** A subscription is a flat fee, so its runs do not count toward the account's monthly cap. The per-run safety limit still applies to every run.

A Claude subscription token does not rotate. Unlike a [ChatGPT subscription](/connect/chatgpt-subscription), there is no refresh chain to keep in step, and using the same subscription on your own machine does not disturb quellbot's token.

### What it never does

- Store the token in plain text, write it to a log, or show it back in the console.
- Send it anywhere except Anthropic and the runner machine doing your run.
- Touch your local Claude Code login. `claude setup-token` mints a separate token.
- Fall back to running the model on the control plane when no runner is available.

## Rotate and revoke

**Rotate** (for example, before it expires, or when someone leaves the team): press **Reconnect Claude** on **Connections, Claude** and run the new command. The new token replaces the old one as soon as it is verified. Runs already in flight finish on the token they started with.

**Disconnect**: open **Paste a token or API key instead** on the Claude tab and press **Disconnect**. Runs on the Claude lane stop until a credential is connected again, unless the server sets `MODEL_CREDENTIAL`: then they fall back to that server-wide credential and carry on, billed to whoever owns it. To stop them too, connect a different credential, or have the operator remove `MODEL_CREDENTIAL`.

**Revoke at the source.** Disconnecting removes the token from quellbot but does not cancel it. To cut it off everywhere, revoke it from your Claude account's settings as well (check Anthropic's help pages for where token and session management currently lives).

::: danger Keep SECRET_KEY stable
Every stored credential is encrypted with `SECRET_KEY`. If it changes, quellbot can no longer read any of them and every account has to reconnect. Set it once, keep it in your secret store, and back it up with the database. See [Backups](/deploy/backups).
:::

::: check
1. **Connections, Claude** shows **Connected**, `claude_oauth_token` and **Subscription · flat rate**.
2. Press **Test connection**. The line under the button reads **Subscription token accepted by Anthropic.**
3. The **Model lane** picker lists the Claude models your plan can use, not only the short built-in list.
4. Comment `/review` on a pull request in an enabled repository. The review arrives, and its footer names a Claude model.
:::

::: trouble
**"Anthropic rejected this token (401). Re-run `claude setup-token`."** The token is expired, revoked, or not a subscription token. Setup tokens last about a year. Run the connect command again to mint a fresh one.

**You pasted an API key into the subscription field (or the reverse).** A key starting `sk-ant-api` is an API key: choose **API key** as the credential type. A value starting `sk-ant-oat` is a subscription token: choose **Subscription token**. The wrong type is sent to Anthropic the wrong way and comes back as a `401`.

**"Token accepted but request was forbidden (403)."** The token is valid, but the plan refused the request: usually its usage limit is used up, or the plan does not include Claude Code. Wait for the limit to reset, or switch to an [Anthropic API key](/connect/anthropic-api-key).

**Runs fail with "hit an Anthropic rate or usage limit".** The subscription's limits are shared with its owner's own Claude use. Space out the work, move busy repositories to an API key, or use a plan with higher limits.

**"`claude setup-token` did not produce a token."** The signed-in Claude account has no subscription that allows setup tokens, or the browser approval was not finished. Sign in with the right account (`claude` then `/login`) and run the command again, or connect an API key.

**"That code is expired or wrong."** Codes last 10 minutes, and pressing **Connect Claude** again replaces the previous one. Get a fresh command from **Connections**.

**The CLI stops with "no quellbot host given", or prints a server that is not yours.** Paste the whole command from the console, which ends in `--host` with your server's address, and check `QUELLBOT_HOST` in your shell. See [The connect CLI](/connect/cli#point-it-at-your-server).

**Connections shows Connected, but runs say no model credential is available.** The server's `SECRET_KEY` changed since the token was saved, so it can no longer be decrypted. Put the old `SECRET_KEY` back, or reconnect.
:::
