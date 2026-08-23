# quellbot-connect

Attach a model or runner credential to your [quellbot](https://quellbot.dev) account from the machine where you already use the tool.

Get the command from the console (**Connections → Get my connect command**) and run it:

```bash
npx quellbot-connect codex  ABCD-2345    # ChatGPT / Codex, one browser approval
npx quellbot-connect claude ABCD-2345    # Claude subscription token
npx quellbot-connect fly    ABCD-2345    # Fly.io runner token
```

The code **is** the identity: it is minted for one signed-in account and expires in 10 minutes. Nothing to install, no separate login, no redirect.

## Codex: two ways, pick by what you have

**1. Authorize quellbot separately (default).** `npx quellbot-connect codex <CODE>` runs OpenAI's device-code flow in a throwaway `CODEX_HOME`. quellbot gets its own credential and your local `codex` login is untouched.

> ChatGPT requires **device code authorization** to be enabled once, under [Settings -> Security](https://chatgpt.com/#settings/Security). If it is off, the CLI says so and stops; turn it on and re-run.

**2. An OpenAI API key.** Nothing to authorize, and API keys do not rotate:

```bash
OPENAI_API_KEY=sk-... npx quellbot-connect codex <CODE>
```

## Claude

`npx quellbot-connect claude <CODE>` runs `claude setup-token` for you, you approve in the browser, and the token it prints is captured and uploaded. Nothing to copy.

That token is static for about a year, so unlike Codex there is no chain to rotate and nothing to conflict with your local login. `$CLAUDE_CODE_OAUTH_TOKEN` or `$ANTHROPIC_API_KEY` are used instead when set.

## Fly

`npx quellbot-connect fly <CODE>` mints a **year-long org token** for you (`fly tokens create org`) and uploads it.

It deliberately does not use `fly auth token`: that returns the CLI's own session macaroon, which expires and rotates, so it works the day you connect and then quietly starts refusing to launch machines. `$FLY_API_TOKEN` is used instead when set.

## Pointing at another host

For local development against your own control plane:

```bash
npx quellbot-connect codex ABCD-2345 --host http://localhost:8788
# or: export QUELLBOT_HOST=http://localhost:8788
```

## What it does not do

Zero dependencies, and it installs nothing. It never modifies your existing credentials. The only network calls are the provider's own login flow and a single POST to the host you specify.
