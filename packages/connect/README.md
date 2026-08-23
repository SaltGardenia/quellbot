# quellbot-connect

Attach a model or runner credential to your [quellbot](https://quellbot.vercel.app) account from the terminal.

```bash
npx quellbot-connect codex     # ChatGPT / Codex, via one browser approval
npx quellbot-connect claude    # Claude subscription token
npx quellbot-connect fly       # Fly.io runner token
```

## Identity: your GitHub CLI session

quellbot knows you by your GitHub login, and you are already signed in to GitHub. The helper reads `gh auth token`, sends it once so the server can identify you, and never stores it. So there is no pairing code, no callback server, and no second login.

Run `gh auth login` first if you have not.

## Codex: a separate credential, not a copy of yours

`npx quellbot-connect codex` runs the OpenAI **device-code** flow into a throwaway `CODEX_HOME` and uploads the credential that produces. You approve once in the browser and never handle a token.

It deliberately does **not** read your `~/.codex/auth.json`. That chain's refresh token rotates on every use, so copying it would leave your machine and quellbot fighting over the same token until one of them is invalidated. Two independent credentials cannot collide.

If `OPENAI_API_KEY` is set, that is used instead (an API key does not rotate).

## Claude and Fly

- **Claude**: run `claude setup-token` and paste the value when prompted. That token is static for about a year, so there is nothing to rotate.
- **Fly**: read from `$FLY_API_TOKEN`, or `fly auth token` if you are signed in to flyctl.

## Self-hosting

```bash
npx quellbot-connect codex --host https://your-instance
# or: export QUELLBOT_HOST=https://your-instance
```

## What it does not do

Zero dependencies, and it installs nothing. It never modifies your existing credentials. The only network calls are the provider's own login flow and a single POST to the host you specify.
