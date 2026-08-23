# quellbot-connect

Attach a model or runner credential to your [quellbot](https://quellbot.vercel.app) account from the machine where you already use the tool.

Get the command from the console (**Connections → Get my connect command**) and run it:

```bash
npx quellbot-connect codex  ABCD-2345    # ChatGPT / Codex, one browser approval
npx quellbot-connect claude ABCD-2345    # Claude subscription token
npx quellbot-connect fly    ABCD-2345    # Fly.io runner token
```

The code **is** the identity: it is minted for one signed-in account and expires in 10 minutes. Nothing to install, no separate login, no redirect.

## Codex: a separate credential, not a copy of yours

`codex` runs OpenAI's **device-code** flow in a throwaway `CODEX_HOME` and uploads the credential that produces. You approve once in the browser and never handle a token.

It deliberately does **not** read your `~/.codex/auth.json`. That chain's refresh token rotates on every use, so copying it would leave your machine and quellbot fighting over the same token until one of them is invalidated. Two independent credentials cannot collide.

If `OPENAI_API_KEY` is set, that is used instead (an API key does not rotate).

## Claude and Fly

- **Claude**: run `claude setup-token` and paste the value when prompted. That token is static for about a year, so there is nothing to rotate.
- **Fly**: read from `$FLY_API_TOKEN`, or `fly auth token` if you are signed in to flyctl.

## Self-hosting

```bash
npx quellbot-connect codex ABCD-2345 --host https://your-instance
# or: export QUELLBOT_HOST=https://your-instance
```

## What it does not do

Zero dependencies, and it installs nothing. It never modifies your existing credentials. The only network calls are the provider's own login flow and a single POST to the host you specify.
