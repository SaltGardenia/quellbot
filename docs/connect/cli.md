# The connect CLI

`quellbot-connect` is a small command-line tool that moves a credential from your machine into your quellbot server without pasting secrets into a browser. It runs the provider's own sign-in where you already use Claude, Codex or Fly, and sends the result to your server with a short-lived code from the console.

This page covers how it finds your server, getting a code, each of its commands, every flag and variable it reads, and exactly what it sends.

## How it works

```mermaid
sequenceDiagram
  autonumber
  actor You
  participant CP as Your quellbot<br/>server
  participant CLI as quellbot-connect<br/>(your machine)
  participant P as Provider CLI<br/>(claude, codex, fly)

  You->>CP: Connections, Connect ...
  CP-->>You: code, 10 minutes
  You->>CLI: npx quellbot-connect <target> <CODE> --host <your server>
  CLI->>P: sign in or mint a token
  P-->>CLI: credential
  CLI->>CP: POST /api/connect<br/>Bearer CODE, {kind, secret}
  CP->>CP: code valid? (10 min, 3 uses)
  CP->>CP: verify with the provider
  CP->>CP: encrypt with SECRET_KEY, store
  CP-->>CLI: 200, saved to @account
```

The code is the identity. The console mints it for the account you are signed in as, so the CLI needs no GitHub login of its own, and whoever runs the command connects a credential to that account and no other.

## Run it

There is nothing to install. It needs Node.js 18 or later, has no dependencies, and runs with `npx`:

```sh
npx quellbot-connect <target> <CODE> --host https://<your-server>
```

`<target>` is `claude`, `codex` or `fly`. Contributors working from a checkout can run the same file directly with `node packages/connect/index.js`.

## Point it at your server

The host is required and has no default: the CLI only ever sends a credential to the server you name. The command the console shows already ends in `--host` with your server's address, taken from the server's own `PUBLIC_URL`, so pasting it whole is enough. To give the host yourself:

```sh
# one command
npx quellbot-connect claude ABCD-2345 --host https://quellbot.example.com

# or once per shell
export QUELLBOT_HOST=https://quellbot.example.com
npx quellbot-connect claude ABCD-2345
```

`--host` wins over `QUELLBOT_HOST`. Write it as `--host <url>` with a space: the `--host=<url>` form is not read.

| Host | What the CLI does |
| --- | --- |
| Neither `--host` nor `QUELLBOT_HOST` | Stops before signing in to anything, and tells you to copy the command from your console under Connections |
| An `https://` address | Uses it |
| An `http://` address on this machine (`localhost`, `127.0.0.1`, `::1`) | Uses it, for development, for example `--host http://localhost:8788` |
| Any other `http://` address | Refuses it: a credential never travels unencrypted |

The CLI prints the host on its second line, and again just before it sends the credential, so you can check it:

```text
┌  quellbot connect claude
│
◇  connecting Claude (Anthropic) to https://quellbot.example.com
│
◇  using the token from $CLAUDE_CODE_OAUTH_TOKEN
│
◇  sending the credential to https://quellbot.example.com
```

## Get a code

1. Open the console and go to **Connections**.
2. Press **Connect Claude**, **Connect Codex** or **Connect Fly.io** (the buttons read **Reconnect** when something is already connected). On the **Get started** page the button is **Get the connect command**.
3. The page shows the whole command, with a code such as `ABCD-2345` and `--host` set to your server.

| Rule | Detail |
| --- | --- |
| Lifetime | 10 minutes |
| Uses | Up to 3 successful connects, so one code can connect Claude, Codex and Fly in one sitting. Swap the target in the command. |
| Failed attempts | Do not use up the code: it is only counted once a credential is verified and saved |
| New code | Pressing a connect button again replaces the account's previous code |
| Rate limit | About 10 attempts per minute from one address; more are answered with `429` |

## The commands

### `claude`

```sh
npx quellbot-connect claude <CODE> --host https://<your-server>
```

Connects the Claude lane. It uses the first of these that applies:

| Source | Sent as | See |
| --- | --- | --- |
| `CLAUDE_CODE_OAUTH_TOKEN` is set | Subscription token | [Claude subscription](/connect/claude-subscription) |
| `ANTHROPIC_API_KEY` is set | API key | [Anthropic API key](/connect/anthropic-api-key) |
| The `claude` CLI is installed | Runs `claude setup-token`, you approve in the browser, and the token is read from its output | [Claude subscription](/connect/claude-subscription#connect-it) |
| Otherwise | Asks you to paste a token. A value starting `sk-ant-oat` is sent as a subscription token, anything else as an API key | |

### `codex`

```sh
npx quellbot-connect codex <CODE> --host https://<your-server>
```

Connects the Codex lane:

| Source | Sent as | See |
| --- | --- | --- |
| `OPENAI_API_KEY` is set | API key | [OpenAI API key](/connect/openai-api-key) |
| Otherwise | Runs `codex login --device-auth` in a temporary folder, you approve in the browser, and the new sign-in is sent. The folder is deleted afterwards | [ChatGPT subscription](/connect/chatgpt-subscription#connect-it) |

The ChatGPT path needs the Codex CLI (`npm i -g @openai/codex`) and device code authorization turned on in [ChatGPT, Settings, Security](https://chatgpt.com/#settings/Security). It never reads or changes your own `~/.codex/auth.json`.

### `fly`

```sh
npx quellbot-connect fly <CODE> --host https://<your-server>
```

Connects the Fly.io runner:

| Source | Sent as |
| --- | --- |
| `FLY_API_TOKEN` is set | That token |
| `flyctl` is installed and signed in | Mints an organisation token named `quellbot-runner`, valid for a year, with `fly tokens create org`. It picks your `personal` organisation if you have one, otherwise the first one listed |
| An older `flyctl` without that command | Falls back to your session token from `fly auth token`, and warns that it will expire |

To use a different organisation, mint the token yourself and pass it in:

```sh
FLY_API_TOKEN="$(fly tokens create org my-team --name quellbot-runner --expiry 8760h)" \
  npx quellbot-connect fly ABCD-2345 --host https://quellbot.example.com
```

The server creates the sandbox app on your first run, named `<account>-quellbot-sandbox`, and needs `DEFAULT_SANDBOX_IMAGE` set to know what to launch. See [Fly.io](/deploy/fly).

## Reference

**Arguments**

| Argument | Meaning |
| --- | --- |
| `<target>` | `claude`, `codex` or `fly` |
| `<CODE>` | The connect code from the console. Can also be given as `--code <CODE>` or `QUELLBOT_CODE` |

**Flags**

| Flag | Meaning |
| --- | --- |
| `--host <url>` | Your quellbot server. Required, unless `QUELLBOT_HOST` is set, which it overrides. Must be `https://`, or `http://` on this machine |
| `--code <CODE>` | The connect code, if not given as the second argument |
| `-h`, `--help` | Print usage and exit |

**Environment variables**

| Variable | Used by | Effect |
| --- | --- | --- |
| `QUELLBOT_HOST` | all | Your server, when `--host` is not given. One of the two is required |
| `QUELLBOT_CODE` | all | The connect code, when not given on the command line |
| `CLAUDE_CODE_OAUTH_TOKEN` | `claude` | Send this subscription token instead of running `claude setup-token` |
| `ANTHROPIC_API_KEY` | `claude` | Send this API key (only when `CLAUDE_CODE_OAUTH_TOKEN` is not set) |
| `OPENAI_API_KEY` | `codex` | Send this API key instead of the ChatGPT sign-in |
| `FLY_API_TOKEN` | `fly` | Send this token instead of minting one |

**Exit codes**

| Code | Meaning |
| --- | --- |
| `0` | Connected, or help was printed |
| `1` | Nothing was connected: a missing or refused host, a missing code, a failed sign-in, a rejected credential or an unreachable server |
| `130` | Cancelled with Ctrl+C. The provider's sign-in is stopped too |

## What it sends

One request, to the host you gave:

```http
POST /api/connect HTTP/1.1
Host: quellbot.example.com
Authorization: Bearer ABCD-2345
Content-Type: application/json

{"kind": "claude_oauth", "secret": "sk-ant-oat01-..."}
```

`kind` is one of `claude_oauth`, `claude_api_key`, `codex_chatgpt`, `codex_api_key` or `fly`. The server checks the code, verifies the credential with its provider, and only then encrypts and stores it with `SECRET_KEY`. How each credential is checked is on its own page.

| Server answers | The CLI shows |
| --- | --- |
| `200` | `saved <kind> credential to account @<account>` |
| `401` | That code is expired or wrong. Get a fresh command from the console under Connections. |
| `400` | Why the provider rejected the credential, for example *Anthropic rejected this token (401)* |
| `429` | `rate_limited`: wait a minute and run it again |

### What it never does

- Install anything, or write anything outside a temporary folder that it deletes.
- Read or change your existing Claude, Codex or Fly logins. The Claude and Fly paths mint new tokens; the Codex path signs in separately.
- Send the credential anywhere except the host you gave it, or guess a host when you gave none.
- Send a credential over plain `http://` to another machine.
- Store the credential on your machine.

::: check
1. The last lines read `saved <kind> credential to account @<account>` and `done.`
2. The host on the second line, and on the `sending the credential to` line, is your server.
3. **Connections** in the console shows the credential as **Connected**, with the same last four characters.
:::

::: trouble
**"no quellbot host given".** Neither `--host` nor `QUELLBOT_HOST` was set. Copy the whole command from your console under **Connections**; it ends in `--host` with your server's address.

**"refusing to send a credential to http://...: it is not https".** Use your server's `https://` address. Plain `http://` is only accepted for `localhost`.

**The host the CLI prints is not your server.** `QUELLBOT_HOST` in your shell points somewhere else, or the server's `PUBLIC_URL` is wrong, so the console printed the wrong address. Press Ctrl+C before it sends, then fix `QUELLBOT_HOST` or `PUBLIC_URL`.

**"could not reach https://your-server: fetch failed".** The address is wrong, the server is down, or its certificate is not trusted by your machine. Open `https://<your-server>/healthz` in a browser to check.

**"That code is expired or wrong."** Codes last 10 minutes, and a new connect button press replaces the old code. A code also stops working after three successful connects. Get a fresh command.

**"missing your connect code."** The code was not given. Paste the whole command from the console, or pass `--code`.

**`rate_limited`.** Too many attempts from your address in a minute. Wait a minute and try once more.

**"Unknown target".** The first argument must be `claude`, `codex` or `fly`.

**It used a key from your shell when you wanted to sign in.** `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` and `FLY_API_TOKEN` all take priority over signing in. `unset` the one in the way and run the command again.

**Fly: "This deployment has no sandbox image configured."** The server needs `DEFAULT_SANDBOX_IMAGE`. Set it and restart the server, then connect again.

**Fly: "Fly rejected this token for app ...".** The token cannot see or create that app, usually because it belongs to a different organisation. Mint one for the right organisation, as shown under [`fly`](#fly).
:::
