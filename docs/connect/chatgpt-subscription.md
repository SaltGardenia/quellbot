# ChatGPT subscription

quellbot can run the OpenAI Codex CLI on a ChatGPT subscription that includes Codex. You sign in once with Codex's device-code flow through the connect CLI, and quellbot receives a credential of its own, separate from your local `codex` login. From then on it keeps that credential alive by itself.

That last part is what makes this credential different from all the others. A ChatGPT sign-in is a **chain** of tokens whose refresh token changes every time it is used, so quellbot refreshes it before each run and brings back any rotation a run makes. This page covers connecting it, how that refresh cycle works, what happens when OpenAI rejects the chain, and how to rotate and revoke it.

## When to choose it

| | ChatGPT subscription | [OpenAI API key](/connect/openai-api-key) |
| --- | --- | --- |
| How you pay | A flat monthly fee you already pay | Per token, on your OpenAI account |
| What limits you | The plan's Codex usage limits, shared with your own ChatGPT and Codex use | Your API rate limits and the spend limit you set with OpenAI |
| quellbot's monthly cap | Not applied: quellbot cannot see what a flat plan costs | Applied to every run (see [Budgets and alerts](/use/budgets)) |
| Credential | A rotating sign-in chain (an `auth.json`) | A static `sk-...` key |
| Needs care | Yes: can be rejected and need reconnecting | No: works until you delete it |
| Model picker | The built-in list of Codex models | The built-in list plus your organisation's live list |
| Best for | A team that already pays for ChatGPT and uses Codex moderately | Heavy use, predictable automation, per-run cost in the console |

::: warning Check your provider's terms
Whether a ChatGPT subscription may be used to drive an automated tool like quellbot is decided by OpenAI's terms for your plan, and those terms change. Read OpenAI's current terms for your plan before connecting a subscription. If in doubt, use an [OpenAI API key](/connect/openai-api-key), which is made for this.
:::

## Before you start

- A quellbot server you can reach over HTTPS, with its console at `https://<your-server>/app` and `PUBLIC_URL` set to that `https://` address. See [Deploy](/deploy/fly).
- A runner connected under **Connections**.
- On your own machine: Node.js 18 or later, and the Codex CLI (`npm i -g @openai/codex`). You do not need to be signed in to it.
- **Device code authorization turned on** for your ChatGPT account. ChatGPT requires this once, under [Settings, Security](https://chatgpt.com/#settings/Security). Without it, Codex stops before showing a code.

## Connect it

```mermaid
sequenceDiagram
  autonumber
  actor You
  participant CP as Your quellbot<br/>server
  participant CLI as quellbot-connect<br/>(your machine)
  participant CX as codex login<br/>--device-auth
  participant O as OpenAI

  You->>CP: Connections, Connect Codex
  CP-->>You: command with a code (10 min)
  You->>CLI: run it
  CLI->>CLI: throwaway CODEX_HOME
  CLI->>CX: start
  CX->>O: ask for a device code
  O-->>CX: URL and one-time code
  CX-->>You: shows both, browser opens
  You->>O: enter the code, approve
  CX->>O: poll until approved
  O-->>CX: id, access and refresh tokens
  CX->>CLI: auth.json in the temp dir
  CLI->>CP: POST /api/connect, code + auth.json
  CP->>CP: check shape and expiry
  CP->>CP: encrypt with SECRET_KEY, store
  CP-->>CLI: saved to @account
  CLI->>CLI: delete the temp dir
```

1. **Get a connect code.** Open the console, go to **Connections**, select the **Codex** tab and press **Connect Codex**. The page shows a command like this, valid for 10 minutes:

   ```sh
   npx quellbot-connect codex ABCD-2345 --host https://quellbot.example.com
   ```

2. **Run it.** `--host` is your server's address, filled in by the console, and the only place the credential is sent. The CLI refuses to run without it. See [The connect CLI](/connect/cli#point-it-at-your-server).

3. **Approve in the browser.** The CLI runs `codex login --device-auth` in a temporary folder and opens the page Codex prints. Enter the one-time code shown in your terminal, sign in with the ChatGPT account whose subscription quellbot should use, and approve.

   ```text
   ┌  quellbot connect codex
   │
   ◇  connecting Codex (OpenAI) to quellbot.example.com
   │
   ●  signing in via Codex device authorization. open the URL Codex prints
   │  below, enter the one-time code, and approve in your browser.
   │
   │  $ codex login --device-auth
   │
   │  ... Codex prints a URL and a one-time code here ...
   │  » opened https://auth.openai.com/... in browser (paste manually if it didn't open)
   ◇  authorized
   │
   ◇  saved codex_chatgpt credential to account @your-org
   │
   └  done.
   ```

4. **Back in the console**, reload **Connections**. The Codex tab shows **Connected**, the kind `chatgpt_token` and the last four characters of the stored credential.

5. **Pick the lane.** Under **Model lane**, set the default lane to **Codex**, or set it per repository under **Repositories, Configure**. Choose a model and a reasoning effort. See [Models and effort](/connect/models).

### Why quellbot gets its own sign-in

The connect CLI never reads your `~/.codex/auth.json`. It signs in again into a throwaway folder, sends what that produces, and deletes the folder. This matters because the refresh token in a ChatGPT sign-in changes every time it is used and the old one stops working. If your laptop and quellbot shared one chain, whichever refreshed first would leave the other holding a dead token. With two separate sign-ins, your own `codex` keeps working and so does quellbot.

The console does not offer a paste box for a ChatGPT subscription for the same reason: a copy of an `auth.json` goes stale as soon as either side refreshes. Use the command. The paste box on the Codex tab is for [OpenAI API keys](/connect/openai-api-key) only.

## What quellbot does with it

**Checks it before saving.** A ChatGPT sign-in cannot be tested against OpenAI's public API, so quellbot checks it offline:

- It must be a complete `auth.json` with an `id_token`, an `access_token` and a `refresh_token`. The CLI checks this too before sending.
- If the token says it has already expired, it is refused: **This ChatGPT session has expired.**
- Otherwise it is saved with **ChatGPT (auth.json) looks valid. It will be confirmed on the first run.**

Saving a new chain also clears any earlier rejection (see [When OpenAI rejects the chain](#when-openai-rejects-the-chain)).

**Stores it encrypted.** The whole `auth.json` is encrypted with AES-256-GCM under a key derived from your server's `SECRET_KEY` (`src/shared/crypto.ts`). The console shows only its kind and last four characters.

**Hands it to one run at a time.** The control plane decrypts it for a run on the Codex lane and passes it to the runner machine. There it is written to Codex's own `auth.json`, readable only by the run, and the run's copy disappears with the machine.

**Does not meter it.** A subscription is a flat fee, so its runs do not count toward the account's monthly cap. The per-run safety limit still applies.

**Refreshes it before every run, and brings rotations back.** The next two sections explain how.

### The refresh and writeback cycle

```mermaid
sequenceDiagram
  autonumber
  participant CP as Control plane
  participant DB as Database
  participant O as OpenAI<br/>auth
  participant R as Runner<br/>machine

  CP->>DB: read chain A (decrypt)
  alt access token expires within 5 min
    CP->>O: refresh with A's refresh token
    O-->>CP: chain B (new refresh token)
    CP->>DB: store B only if still A
  end
  CP->>CP: mint a one-time writeback slot
  CP->>R: run with chain B + slot URL
  R->>R: Codex runs, may refresh to C
  R->>CP: POST auth.json (chain C) to the slot
  CP->>DB: store C only if still B
  R-->>CP: machine destroyed
```

1. **Before each run on the Codex lane** (a plan, a build, a review, a CI triage or a reply), the control plane reads the stored chain and looks at when its access token expires. If that is less than five minutes away, or cannot be read, it exchanges the refresh token with OpenAI for a new chain (`src/tenant/codex-refresh.ts`, `src/adapters/providers/codex-oauth.ts`).
2. **Several runs at once share one refresh.** If three reviews start together, the first refreshes and the other two wait for its result, so the same refresh token is never spent twice.
3. **The new chain is saved with a compare-and-swap.** It is written only if the stored chain is still the one the refresh started from. If something else saved a newer chain in the meantime, quellbot keeps the newer one and uses it.
4. **The run gets a writeback slot.** Codex may refresh the chain itself during a long run, inside the runner machine. That machine is destroyed at the end, so the control plane gives the run a one-time URL, valid for 90 minutes, to send its final `auth.json` back to (`src/server/codex-writeback.ts`).
5. **The returned chain is saved with the same compare-and-swap**, against the chain the run started from. A late answer from an old run can never overwrite a newer chain. The server only accepts a complete `auth.json`, and a failed writeback never fails the run.

If OpenAI cannot be reached, or answers with a server error, quellbot keeps the chain it has and runs with it. A stale token that may still work beats refusing to run.

### When OpenAI rejects the chain

If OpenAI answers a refresh with `invalid_grant` (or `invalid_request`), the refresh token has already been used or has been revoked. Because it changes on every use, it can never work again. quellbot treats that as permanent and **latches** the connection as rejected, rather than retrying it on every run.

```mermaid
stateDiagram-v2
  direction LR
  [*] --> Connected: connect CLI
  Connected --> Rejected: refresh answered invalid_grant
  Rejected --> Connected: reconnect
  Connected --> [*]: Disconnect
```

A successful refresh, a writeback, or OpenAI being briefly unreachable all leave the connection **Connected**. Only a refused refresh moves it to **Rejected**. While the connection is rejected:

- **Connections** shows a banner: *OpenAI rejected this ChatGPT connection on (date), so Codex runs are paused. ChatGPT sessions rotate and expire, so reconnect below to resume.*
- Every repository on the Codex lane stops making model calls. quellbot does not quietly switch them to Claude.
- A **pull request review** posts a comment that names the problem and the fix:

<div class="qb-comment">
<div class="qb-comment-head"><b>quellbot</b><span class="qb-comment-bot">bot</span>commented<span class="qb-comment-where">PR #57</span></div>
<div class="qb-comment-body">

<h3>quellbot</h3>

I couldn't review: This ChatGPT connection was rejected by OpenAI and needs reconnecting.

ChatGPT sessions rotate and expire, so this needs reconnecting rather than a key rotation: get the connect command under **Connections → Codex** in the console (https://quellbot.example.com/app/connections) and run it. It names this instance with `--host`, so the new credential comes straight back here.

<sub>quellbot · advisory.</sub>

</div>
</div>

- A **plan or build** posts a comment on the issue asking you to reconnect under **Connections, Codex**, then re-trigger.
- **CI triage** and **replies** are skipped, and the server log says why.

The latch clears the moment you connect a new chain. Get a fresh command from **Connections, Codex** and run it.

### What it never does

- Read, copy or change your own `~/.codex/auth.json`.
- Store the chain in plain text, write it to a log, or show it back in the console.
- Send it anywhere except OpenAI and the runner machine doing your run.
- Keep retrying a chain OpenAI has rejected.
- Fall back to the Claude lane when the Codex connection is not usable.

## Rotate and revoke

**Rotate or reconnect**: press **Reconnect Codex** on **Connections, Codex** and run the new command. The new chain replaces the old one and clears any rejection. There is nothing to rotate by hand while it works: quellbot refreshes it by itself.

**Disconnect**: on the Codex tab, open **Use an OpenAI API key instead** and press **Disconnect**. Runs on the Codex lane stop until a credential is connected again.

**Revoke at the source.** Disconnecting removes the chain from quellbot but does not end the sign-in at OpenAI. To end it there too, sign out of that session from your ChatGPT account's security settings (check OpenAI's help pages for where session management currently lives). quellbot will then latch the connection as rejected at its next refresh.

::: check
1. **Connections, Codex** shows **Connected** and `chatgpt_token`, with no red banner.
2. Set one test repository to the Codex lane under **Repositories, Configure**.
3. Comment `/review` on a pull request there. The review arrives, and its footer names the Codex model.
4. After a few hours, trigger another review. It still works: quellbot refreshed the chain on its own. The server log shows `[codex] refreshed OAuth chain for @<account>`.
:::

::: trouble
**The CLI stops with "ChatGPT needs device-code authorization enabled".** Turn on device code authorization once at [ChatGPT, Settings, Security](https://chatgpt.com/#settings/Security) and run the command again. Or connect an [OpenAI API key](/connect/openai-api-key) instead: `OPENAI_API_KEY=sk-... npx quellbot-connect codex <CODE> --host <your-server>`.

**"the `codex` CLI is not installed".** Install it with `npm i -g @openai/codex`, then run the command again.

**"the credential Codex produced is incomplete" or "Codex signed in but wrote no credential file".** Your Codex CLI is too old for this flow. Update it with `npm i -g @openai/codex@latest`.

**A red banner: "OpenAI rejected this ChatGPT connection".** The refresh chain was spent or revoked, for example because someone signed out of all sessions, or because a copy of the same `auth.json` was used somewhere else. Reconnect with a fresh command. Never give quellbot a chain that another machine also uses.

**"This ChatGPT session has expired" when connecting.** The sign-in was too old by the time it reached the server. Run the command again and send it straight away.

**Test connection says "This ChatGPT session has expired", but reviews still work.** The test only reads the expiry written inside the stored token and does not refresh it. Between runs that token can pass its expiry, and quellbot refreshes it at the start of the next run. Trust the red banner, not this line: if there is no banner, the connection is fine.

**Runs start but reviews say "The review run ended without an answer".** Codex could not sign in with the stored chain inside the runner. Reconnect. If it keeps happening, check that `PUBLIC_URL` is your `https://` address, so runs can send rotated chains back.

**Codex runs fail with a usage limit.** The plan's Codex limits are shared with the owner's own ChatGPT and Codex use. Lower the reasoning effort (see [Models and effort](/connect/models#effort-levels)), space out the work, or move busy repositories to an API key.

**"That code is expired or wrong."** Codes last 10 minutes, and pressing **Connect Codex** again replaces the previous one. Get a fresh command.

**The CLI stops with "no quellbot host given", or prints a server that is not yours.** Paste the whole command from the console, which ends in `--host` with your server's address, and check `QUELLBOT_HOST` in your shell. See [The connect CLI](/connect/cli#point-it-at-your-server).
:::
