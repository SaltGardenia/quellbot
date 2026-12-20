# quellbot-connect

Attach a model or runner credential to your account on your own [quellbot](https://quellbot.dev) instance, from the machine where you already use the tool.

Get the command from your instance's console and run it. On **Connections**, press **Connect Claude**, **Connect Codex** or **Connect Fly.io** (or **Reconnect ...** when one is already connected); on **Get started**, press **Get the connect command**. The console shows the whole line, ready to paste:

```bash
npx quellbot-connect codex  ABCD-2345 --host https://quellbot.example.com   # ChatGPT / Codex, one browser approval
npx quellbot-connect claude ABCD-2345 --host https://quellbot.example.com   # Claude subscription token
npx quellbot-connect fly    ABCD-2345 --host https://quellbot.example.com   # Fly.io runner token
```

The code **is** the identity: it is minted for one signed-in account and expires in 10 minutes. Nothing to install, no separate login, no redirect.

## The host is required

`--host` (or the `QUELLBOT_HOST` environment variable) names the quellbot instance your credential is sent to, and there is no default. The console fills it in from the server's own `PUBLIC_URL`, so a copied command always points back at the instance that issued the code.

- With neither `--host` nor `QUELLBOT_HOST`, the CLI stops before minting anything and tells you to copy the command from your console.
- It refuses a plain `http://` host unless it is this machine (`localhost`, `127.0.0.1` or `::1`).
- Just before sending, it prints the host the credential is going to, so a wrong destination is visible in the output.

## Codex: two ways, pick by what you have

**1. Authorize quellbot separately (default).** The Codex command from the console (`npx quellbot-connect codex <CODE> --host <URL>`) runs OpenAI's device-code flow in a throwaway `CODEX_HOME`. quellbot gets its own credential and your local `codex` login is untouched.

> ChatGPT requires **device code authorization** to be enabled once, under [Settings -> Security](https://chatgpt.com/#settings/Security). If it is off, the CLI says so and stops; turn it on and re-run.

**2. An OpenAI API key.** Nothing to authorize, and API keys do not rotate:

```bash
OPENAI_API_KEY=sk-... npx quellbot-connect codex <CODE> --host <URL>
```

## Claude

The Claude command from the console (`npx quellbot-connect claude <CODE> --host <URL>`) runs `claude setup-token` for you, you approve in the browser, and the token it prints is captured and uploaded. Nothing to copy.

That token is static for about a year, so unlike Codex there is no chain to rotate and nothing to conflict with your local login. `$CLAUDE_CODE_OAUTH_TOKEN` or `$ANTHROPIC_API_KEY` are used instead when set.

## Fly

The Fly command from the console (`npx quellbot-connect fly <CODE> --host <URL>`) mints a **year-long org token** for you (`fly tokens create org`) and uploads it.

It deliberately does not use `fly auth token`: that returns the CLI's own session macaroon, which expires and rotates, so it works the day you connect and then quietly starts refusing to launch machines. `$FLY_API_TOKEN` is used instead when set.

## Local development

Against a control plane on your own machine, plain http is allowed:

```bash
npx quellbot-connect codex ABCD-2345 --host http://localhost:8788
# or: export QUELLBOT_HOST=http://localhost:8788
```

## What it does not do

Zero dependencies, and it installs nothing. It never modifies your existing credentials. The only network calls are the provider's own login flow and a single POST to the host you specify.
