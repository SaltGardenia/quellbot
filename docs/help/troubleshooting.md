# Troubleshooting

Problems listed by what you see, not by where they come from. Each table row pairs a symptom, a comment or a log line with its cause and the fix. The messages are copied from the code, so you can search this page for the exact text you have.

## Start here: read the log

Almost every problem leaves one line in the server log that names it. quellbot writes one line per event, tagged with the part of the code that wrote it:

```text
warn [engine] features off: account=@acme repo=acme/api lane=claude reason=no Fly runner connected
[build] acme/api#42 via slug_pattern by @octocat
[build] trigger verdict: accepted
```

Warnings and errors start with `warn` or `error`; info lines have no prefix. Set `LOG_FORMAT=json` for one JSON object per line, and `LOG_LEVEL=debug` for more detail. Secret-shaped strings are replaced with `[REDACTED]` before a line is written.

::: code-group
```sh [Fly.io]
fly logs -a <your-quellbot-app>
```
```sh [Docker Compose]
docker compose logs -f quellbot
```
```sh [Local checkout]
pnpm dev    # the log is the terminal
```
:::

On GitHub, the App's settings page has **Advanced, Recent Deliveries**: every webhook GitHub sent, the response quellbot gave, and a **Redeliver** button.

Before anything else, run the [doctor](/deploy/doctor): `pnpm doctor` in a checkout, or `node src/cli/quellbot.ts doctor` where the server runs. It checks the settings, the database, the GitHub App, webhooks and the runner, and prints a fix under every **FAIL** or **WARN**.

## Find your symptom

| You see | Most likely cause | Go to |
| --- | --- | --- |
| The server exits at boot | A missing or malformed setting, or a failed migration | [The server will not start](#the-server-will-not-start) |
| Recent Deliveries shows `401` | The webhook secret does not match | [Webhook deliveries fail](#webhook-deliveries-fail) |
| A new `fix:` issue gets no reply at all | The author lacks write access, or slug triggers are off | [Nothing happens on an issue](#nothing-happens-on-an-issue) |
| A comment says there is no runner or no credential | Nothing resolved for this repository | [Nothing happens on an issue](#nothing-happens-on-an-issue) |
| "I could not produce a plan for this issue." | The planning run returned nothing | [The plan fails](#the-plan-fails) |
| A plan is posted, then nothing | The build was refused | [Build refused](#build-refused) |
| The run ends **Blocked by policy**, **Errored** or **No confident fix found** | The run reached a terminal state | [The run ended without a pull request](#the-run-ended-without-a-pull-request) |
| No review on a pull request, or stuck on "Reading the diff" | Review is skipped or off for this repository | [No review appeared](#no-review-appeared) |
| A comment says the review run "ended without an answer", or "I could not reach the model" | The sandbox did not start, or the credential was refused | [A review failed](#a-review-failed) |
| A credential test fails, or a run says a token was rejected | The provider refused the credential | [Credential rejected](#credential-rejected) |
| No runner machine or container appears | The runner backend cannot start a sandbox | [The runner did not start](#the-runner-did-not-start) |
| Sign-in fails or says you are not a member | OAuth settings, or the account is not served | [Console and sign-in](#console-and-sign-in) |
| Replies, CI triage or release notes stay silent | A switch, the cap, or a missing event subscription | [Replies, CI triage and release notes](#replies-ci-triage-and-release-notes) |

## The server will not start

The server checks every setting before it does anything else, and logs every problem at once.

| You see | Why | Fix |
| --- | --- | --- |
| `warn [boot] no GitHub App is configured yet: open https://<your-server>/setup/github-app to create one, then set the values it shows` | None of the App's ID, private key or webhook secret is set, so the server started in setup mode. No webhook can verify until the App exists. | Open the setup page, create the App, set the values it shows, and restart. See [Create the GitHub App](/deploy/github-app). |
| `error [boot] quellbot cannot start: 2 settings need fixing (see docs/configure/environment.md)` followed by one line per problem | A required setting is missing, or a value does not parse. | Fix each line it lists. The [environment reference](/configure/environment) says what each variable takes. |
| `  GITHUB_APP_ID is not set. The App's numeric ID, from its settings page.` | A required variable is unset. An empty value counts as unset. | Set it in your secret store and restart. |
| `  GITHUB_APP_PRIVATE_KEY is not set, and neither is GITHUB_APP_PRIVATE_KEY_PATH. One of them must hold the App's private key.` | No App key. | Set the whole PEM in `GITHUB_APP_PRIVATE_KEY` (newlines may be written as `\n`), or a file path in `GITHUB_APP_PRIVATE_KEY_PATH`. |
| `  GITHUB_APP_PRIVATE_KEY_PATH names a file that cannot be read (...)` | The path is wrong, or the file is not mounted into the container. | Check the path inside the container or machine. |
| `  PORT ... (it is "eighty").` or a similar line naming a value | A set value does not parse. Secret values are never echoed. | Correct the value. |
| `error [boot] database migration failed: ...` | A migration could not apply, or the database was migrated by a newer release, or a recorded migration name does not match this build's files. | Fix the database error it names. Never edit an applied migration; restore the matching release or a backup. See [Database](/deploy/database). |
| The server starts, but `/healthz` answers `503` with `"db": false` | Postgres did not answer within two seconds. | Check `DATABASE_URL`, the database's status, and the network between them. |
| `warn [boot] console sign-in is off: set GITHUB_APP_CLIENT_ID (or GITHUB_OAUTH_CLIENT_ID) and GITHUB_OAUTH_CLIENT_SECRET` | No OAuth client configured. The server runs, but nobody can sign in. | Set the client ID and secret from the App's settings page. |
| `warn [boot] SECRET_KEY equals GITHUB_WEBHOOK_SECRET; ...` | One secret is doing two jobs. | Rotate the webhook secret on the App and in your environment. |
| `[boot] model credential: UNSET (runs will be refused)` | No deployment-wide `MODEL_CREDENTIAL`. | Not an error: accounts connect their own under **Connections**. Set it only if you want one shared credential. |

## Webhook deliveries fail

Open the App's **Recent Deliveries** and look at the response.

| Response | Why | Fix |
| --- | --- | --- |
| `401 {"error":"bad_signature"}` | The HMAC signature does not match `GITHUB_WEBHOOK_SECRET`. | Put the same secret on the App's settings page and in the server's environment, restart, then **Redeliver**. |
| `401 {"error":"missing_delivery"}` | The request has no `X-GitHub-Delivery` header, so it did not come from GitHub. | Send test events from GitHub, not with a hand-made request. |
| `404 {"error":"not_found"}` | The webhook URL is wrong. The path must be exactly `/webhooks/github`, with no trailing slash or query string. | Set the App's webhook URL to `https://<your-server>/webhooks/github`. |
| `429 {"error":"rate_limited", ...}` | More than 300 requests in a burst, or 10 a second sustained, from one address. | Wait. If many installations share one proxy address, check `TRUST_PROXY`. |
| `202 {"status":"ignored_owner"}`, and `warn [webhook] ignored a issues delivery for @someone: not an account this instance serves (ALLOWED_OWNERS)` | The installation belongs to an account the instance does not serve. | Add the owner to `ALLOWED_OWNERS`, or leave it unset to serve only the App's owner. |
| `202 {"status":"duplicate_delivery"}` | The delivery id was seen before. Redelivering an old event never runs it twice. | Trigger a fresh event instead, for example open a new issue. |
| `202 {"status":"ignored_draft"}` | A draft pull request. | Mark it ready for review. |
| `202 {"status":"ignored", ...}` | An event or action quellbot does not act on. | Nothing to fix. |
| Timeout or "couldn't connect" | GitHub cannot reach the server. | Check that `PUBLIC_URL` is reachable from the internet over `https`. Locally, use a tunnel such as smee. |

## Nothing happens on an issue

quellbot starts a plan only for a newly opened issue whose title starts with a slug (or one of whose body lines does), or a `/build` comment, from someone with write access.

| You see | Why | Fix |
| --- | --- | --- |
| No comment, and `[build] acme/api#42: @someone lacks write access; nothing started` | The issue's author (for a slug) or the commenter (for `/build`) has read or triage access only. An unreadable permission counts as none. | A maintainer replies `/build` on the issue. |
| No comment, and `[build] acme/api is disabled; skipping` | The repository is switched off under **Repositories** in the console. | Enable it. |
| No comment and no `[build]` line | The slug is not at the very start of the title or of a body line, the issue was edited rather than opened, slug triggers are off under **Triggers**, or the App is not subscribed to **Issues** events. | Open a new issue with the slug first, or reply `/build`. Check the App's event subscriptions. |
| "There is no **Fly.io runner** for this repository, so I can't run fixes here." | No Fly runner resolved: none connected for the repository or account, and the deployment's `FLY_API_TOKEN`, `FLY_SANDBOX_APP` and `SANDBOX_IMAGE_DIGEST` are not all set. | Connect one under **Connections, Fly.io**, or set the three variables. Then reply `/build`. |
| "This deployment's **Docker runner** is not set up, so I can't run fixes here." | `RUNNER_BACKEND=docker`, but `DOCKER_HOST` is not a usable address. The boot log has a line saying why. | Fix `DOCKER_HOST` (see [The runner did not start](#the-runner-did-not-start)), restart, reply `/build`. |
| "There is no model credential available for this run, so I can't run fixes here." | No Claude credential for the repository, the account or the deployment. | Connect one under **Connections**, then reply `/build`. |
| "This deployment has no working **runner**, so I can't run fixes here." | `RUNNER_BACKEND` names a backend quellbot does not know. | Set it to `fly-machines` or `docker`. |
| "This repository is set to the **Codex lane**, but no Codex (OpenAI) account is connected." | The lane is Codex and nothing is connected for it. | Connect Codex under **Connections, Codex**, or switch the repository back to Claude. |
| "OpenAI rejected this account's **ChatGPT connection**, so the Codex lane can't run." | The ChatGPT sign-in was refused when quellbot refreshed it. | Run the connect command again from **Connections, Codex**. See [Credential rejected](#credential-rejected). |

## The plan fails

"I could not produce a plan for this issue. That is usually a runner or credential problem rather than the issue itself, so check **Connections** in the console, then comment `/build` to retry."

| Log line | Why | Fix |
| --- | --- | --- |
| `[plan] acme/api#42: no runner resolved; cannot plan` | A runner resolved for the comment checks, but it cannot call back: `PUBLIC_URL` (or `RUNNER_CALLBACK_URL`) is not `https` for Fly, or not a host-local address for Docker. | Use an `https` `PUBLIC_URL`, or set `RUNNER_CALLBACK_URL`. |
| `[runner] fly-machines sandbox start failed: Fly POST /apps/<app>/machines -> 401: ...` | The Fly token is wrong or expired. | Reconnect Fly under **Connections**, or replace `FLY_API_TOKEN`. |
| `[runner] fly-machines sandbox start failed: ... -> <status>: ...` with another status | Fly refused the machine. Its message after the status says what it refused, often the image reference. | Check the sandbox image name, and that your Fly organisation can pull it. |
| `[runner] task 1a2b3c4d returned no result` | The sandbox started but never answered: it could not clone, could not reach `TASK_URL`, the CLI failed, or the credential was refused. | Test the credential under **Connections**. Check the sandbox image matches the server release. On Docker, the failed container's last 40 output lines follow in the log. |

## Build refused

quellbot comments on the issue to say why it did not build, and the log has the matching `[build] trigger verdict:` line. An invalid `.github/quellbot.yml` is caught before the plan; the others can land after it.

| Verdict | Why | What you see on the issue | Fix |
| --- | --- | --- | --- |
| `refused_config` | `.github/quellbot.yml` on the default branch does not validate, or is not valid YAML. | "Your `.github/quellbot.yml` is invalid, so I did not start a run:" and the first problem. Nothing is planned. | Check the file against the [reference](/configure/quellbot-yml), merge a fix, reply `/build`. |
| `refused_state` | The issue was closed, or is a pull request. | "This issue is closed, so I did not start a run." (or, for a pull request, a pointer to `/review`) | Reopen it, then reply `/build`. |
| `refused_permission` | The actor lost write access between the plan and the build. | "Only people with write access to this repository can start a quellbot run, so I did not start one." | A maintainer replies `/build`. |
| `refused_credential` | The credential for the build's lane stopped working after the plan: the Claude credential on the Claude lane, the Codex one on the Codex lane. | "There is no model credential for this run, so I did not start one." | Reconnect it under **Connections**, then reply `/build`. |
| `refused_budget` | The account's metered spend this month reached its cap. | "This account has reached its **$20.00 monthly cap**, so I did not start a run." and a console alert. | Raise the cap under **Usage**, or wait for the month to turn (UTC). |
| `coalesced` | A build for this issue is already running. | "I am already working on this issue, so I did not start a second run." | Wait for the running build to finish. |

The same comment and alert can arrive before any plan: the cap also holds planning, and the log then says `monthly cap reached; not planning`.

If the plan's footer says "Reply `/build` to implement this plan", there is no verdict at all: auto-build is off, and the build is waiting for you.

## The run ended without a pull request

The progress comment on the issue ends in one of these. For a policy block, the run's page in the console lists each rule that fired and its path (recorded in the `policy_verdict` column of its `runs` row).

| Final comment | Detail line | Why | Fix |
| --- | --- | --- | --- |
| **Blocked by policy** | "The proposed change was blocked by 1 policy rule (...). No pull request was opened." | The change touched a protected or denied path, a symlink or submodule, was too large, or added a secret-shaped line. | Narrow the issue, or adjust `paths` in `quellbot.yml` if the rule is yours. Protected paths cannot be unlocked. |
| **No confident fix found** | "The sandbox produced no changes." | The agent finished without changing anything. | Add detail to the issue and reply `/build` with guidance. |
| **No confident fix found** | "The agent was not confident enough in the fix to open a pull request." | The agent's own report said low confidence. | As above. |
| **Errored** | "The agent crashed before producing a result." | The sandbox exited without handing back its files: it crashed, could not clone, ran past `run.timeoutMinutes`, or its image is from an older release. | Look for the `[runner]` line with the reason. Raise `run.timeoutMinutes` (30 at most) or split the issue. Use a sandbox image from the same release as the server. |
| **Errored** | "This run was interrupted by a restart/deploy and did not finish. Re-trigger to try again." | The server restarted while the run was going. | Reply `/build`. |
| **Errored** | "The agent reported a fix but produced no changes to push." | Nothing was left to publish after the gate. | Reply `/build` to retry. |
| **Errored** | "Refused to publish to `...`: quellbot only writes to its own branches." | The branch was not a `quellbot/` branch, or was the default or base branch. | Report it: this should never happen. |
| **Errored** | "An unexpected error stopped this run." | A GitHub call or the sandbox start threw. | The log line just before `[build] terminal: error` names it. |

Runner lines that explain a crash:

| Log line | Why |
| --- | --- |
| `[runner] fly-machines: machine timed out` | The Fly Machine was still running at the deadline and was stopped. |
| `[runner] quellbot-run-1a2b3c4d5e6f was stopped at its deadline; last output:` | The Docker container ran past the deadline. The next lines are its output, redacted. |
| `[runner] quellbot-run-1a2b3c4d5e6f exited with 1; last output:` | The container failed. Look for `reason: clone failed` or `reason: agent run failed` in the output. |

## No review appeared

| You see | Why | Fix |
| --- | --- | --- |
| No 👀, no comment | The pull request is a draft, comes from a `quellbot/` branch or a bot, the repository is disabled, review is off under **Triggers**, or the App is not subscribed to **Pull request** events. | Mark it ready, enable the repository or the switch, or comment `/review`. |
| Nothing after `/review`, and `[review] acme/api#12: /review from @someone, who lacks write access; ignored` | `/review` takes write access. | Ask a maintainer, or set `review.allowAnyCommenter: true` on the default branch. |
| No 👀, and `[review] acme/api#12 skipped: monthly budget cap reached for acme` | A metered account is over its monthly cap. Reviews are skipped quietly, without a comment. | Raise the cap under **Usage**. |
| Stuck on "Reading the diff", and `[review] no credential; skipping` | No credential or no runner for this repository, so review is off. The line before it says which. | See the `features off` reasons below. |
| "The review run ended without an answer, so I posted no findings." or "I could not reach the model to review this time, so nothing was posted." (0.11.0 and older) | The sandbox did not start, or the model provider refused the credential. | [A review failed](#a-review-failed) |
| "The model answered, but not with a review I could read, so I posted no findings." | The reply was not a review, and the retry did not give one either. The log has `error [model-json] review: still no usable JSON after the retry ...` | Comment `/review`. If it keeps happening, try another model under **Connections**. |
| "I couldn't review: ... needs reconnecting rather than a key rotation" | The ChatGPT connection on the Codex lane was rejected. | Run the connect command from **Connections, Codex**. |
| "Nothing textual to review in this diff." | Every file was binary, had no patch, or matched `review.ignore`. | Nothing to fix. |
| Findings only in the summary, and `warn [review] inline/verdict post failed, folding into summary` | GitHub refused the inline review, so every finding went into the summary instead of being lost. | Usually a finding on a line GitHub does not accept. Nothing is lost. |
| The review ignores your `quellbot.yml` | It is read from the pull request's **base** branch, and an invalid file is ignored. | Merge the change first, and check the file against the [reference](/configure/quellbot-yml). |

The `features off` line says exactly why model work is off for an account:

| `reason=` | Fix |
| --- | --- |
| `no Fly runner connected` | Connect Fly under **Connections**, or set the deployment's Fly variables. |
| `the Fly runner is missing its app or image` | Complete the connection: token, sandbox app and image. |
| `Fly Machines cannot call back to http://... (it must be https)` | Make `PUBLIC_URL` or `RUNNER_CALLBACK_URL` an `https` address. |
| `runner containers cannot call back to ... (set RUNNER_CALLBACK_URL to https, or to an address on this host)` | Set `RUNNER_CALLBACK_URL` to the server's address on the Docker network, such as `http://quellbot:8788`. |
| `the Docker runner is not set up (DOCKER_HOST is not an address quellbot can use)` | Fix `DOCKER_HOST`. |
| `RUNNER_BACKEND=... is not a runner quellbot knows` | Use `fly-machines` or `docker`. |

## A review failed

quellbot replaces its progress comment with this when a review run gave it nothing to post:

> The review run ended without an answer, so I posted no findings. Usually the sandbox did not start, or the model provider refused the credential. The server log says which.

Version 0.11.0 and older say "I could not reach the model to review this time, so nothing was posted" for the same problem, and for an unreadable reply too.

Check these in order:

1. **The log.** Find the lines for that pull request, starting at `[review] <owner>/<repo>#<number> reviewing`. A `[runner]` line after it names a problem with the sandbox, and an `[engine]` or `[codex]` line a problem with the account.
2. **The image.** `docker could not pull <image>`, `no matching manifest for linux/arm64/v8` or `sandbox start failed` with a message about the image means the sandbox never started. On Docker, run `docker pull` for the image the boot log names. On Fly, check `SANDBOX_IMAGE_DIGEST`.
3. **The runner.** `cannot reach Docker`, a `401` from Fly, or `refused a task to a sandbox that did not lock its egress down` means the runner is set up wrong. See [The runner did not start](#the-runner-did-not-start), and run the [doctor](/deploy/doctor), which checks the runner without spending anything.
4. **The credential.** If the sandbox started and returned no result, press **Test** under **Connections**. See [Credential rejected](#credential-rejected).

Then comment `/review` on the pull request. Pushing a commit also retries it.

## Credential rejected

**Connections** in the console tests every credential against its provider when you save it, and on demand with **Test**. Only an outright rejection fails the test.

| Message | Why | Fix |
| --- | --- | --- |
| "Anthropic rejected this token (401). Re-run `claude setup-token`." | The Claude subscription token is expired or revoked. | Mint a new one with `claude setup-token` and reconnect it. |
| "Anthropic rejected this API key (401)." | The key is wrong or deleted. | Create a new key in the Anthropic console. |
| "Token accepted but request was forbidden (403) - usage or plan limits." | The token works, but the plan's usage limit is reached. | Wait for the limit to reset, or use another credential. |
| "OpenAI rejected this API key (401)." | The key is wrong or deleted. | Create a new key. |
| "This is not a usable ChatGPT credential (a codex auth.json with id_token, access_token and refresh_token). ..." | A raw token was pasted instead of the full sign-in. | Connect with the command the console shows under **Connections, Codex**. See [The connect CLI](/connect/cli). |
| `[codex] OAuth chain permanently rejected for @acme: ...` | OpenAI refused to refresh the ChatGPT sign-in. quellbot remembers this and stops trying. | Reconnect Codex. A new connection clears it. |
| "Fly rejected this token (401)." or "Fly rejected this token for app "..." (403)." | The Fly token is wrong, expired, or cannot see that app. | Create a token with access to the sandbox app and reconnect. |
| "Could not reach Anthropic: ...", "Could not reach OpenAI: ...", "Could not reach Fly: ..." | The server cannot reach the provider. | Check the server's outbound network and DNS. |

A credential that dies between runs shows up as runs ending **Model provider error** and a **Credential needs reconnecting** alert, once the CLI has given up retrying (about three minutes on the Claude lane). Test it under **Connections**.

## The runner did not start

| You see | Why | Fix |
| --- | --- | --- |
| `error [boot] cannot reach Docker at unix:///var/run/docker.sock (...); runs will fail until it is reachable` | The server cannot open the Docker socket. | Mount the socket into the server's container, or fix `DOCKER_HOST`. See [Docker](/deploy/docker). |
| `[runner] DOCKER_HOST=... is not a unix:// or tcp:// address; the Docker runner is off` | `DOCKER_HOST` has another scheme. TLS daemons are not supported. | Use `unix:///path/to/docker.sock` or `tcp://host:port`. |
| `error [boot] http://... is neither https nor an address on this host, so runner containers cannot call back; set RUNNER_CALLBACK_URL (...)` | Containers would call back over the internet in plain text, so quellbot refuses. | Set `RUNNER_CALLBACK_URL` to an address on the host, such as the compose service name. |
| `docker could not pull <image>: ...` or `docker image <image> is not available (404)` | The sandbox image does not exist or cannot be pulled. | Check `SANDBOX_IMAGE`, or build one: `docker build -t quellbot-sandbox:local sandbox`. |
| `warn [runner-callback] refused a task to a sandbox that did not lock its egress down: ...` | The sandbox image is older than the egress lockdown, or a custom image without `sandbox/init.sh`. The run fails before the agent starts. | Update the sandbox image to the server's release, or rebuild yours from `sandbox/`. See [Upgrading](/deploy/upgrading#_4-update-the-sandbox-image). |
| `reason: could not install the egress firewall (...)` in the sandbox output | The kernel has no nftables support, or (on Docker) the container lacks the capabilities quellbot asks for, for example because a policy strips `CapAdd`. | Run on a kernel with nftables, and let the container keep `NET_ADMIN`, `SETUID`, `SETGID` and `SETPCAP` at start. `SANDBOX_EGRESS=open` gets runs going meanwhile, unprotected. |
| `reason: egress lockdown needs the sandbox to start as root, ...` | Something started the sandbox as a non-root user while egress is locked: your own image's `USER`, or a platform that forces one. | Start it as root; `sandbox/init.sh` drops to the run user itself. |
| `egress: refused <host>:<port> (not on this run's allowlist)` in the sandbox output, and a build that cannot install or fetch something | The build needs a host that is not allowed. | If you trust it, add it to `SANDBOX_EGRESS_REGISTRIES` (for example `npm,pypi,registry.example.com`). See [Runner egress](/understand/security#runner-egress). |
| `[runner] fly-machines sandbox start failed: Fly POST /apps/<app>/machines -> ...` | Fly refused the machine. The status and Fly's message say why: `401` is the token; anything else is usually the app or the image. | Fix the token, app or image under **Connections, Fly.io**. |
| `[runner] could not check the sandbox app: ...` | The Fly token cannot read or create the sandbox app. | Create the app yourself (`fly apps create <name>`) and use a token that can see it. |

## Console and sign-in

| You see | Why | Fix |
| --- | --- | --- |
| A "Sign-in failed" page, and `[console] sign-in failed: no access token` | GitHub did not complete OAuth: the client secret is wrong, or the callback URL on the App is not `<PUBLIC_URL>/auth/github/callback`. | Correct the secret or the callback URL. |
| "You signed in as **@someone**, which is not a member of any GitHub account or organisation this quellbot serves." and `[console] sign-in refused: ...` | The person is not in a served account. | Add their organisation to `ALLOWED_OWNERS` and install the App there, or sign in as another account. |
| Members of an organisation are refused, and `warn [access] could not check whether @someone is a member of @org; the GitHub App needs the organisation "Members: read" permission` | The App lacks **Members: read**. | Add the permission on the App's page and accept it on the organisation's installation. |
| `error [access] could not read the GitHub App owner, so no account is served until it can be` | `ALLOWED_OWNERS` is unset and the App's metadata could not be read. | Check `GITHUB_APP_ID` and the private key, or set `ALLOWED_OWNERS`. |
| Every page redirects to another hostname | The console redirects browsers to `PUBLIC_URL`. | Set `PUBLIC_URL` to the address you use. |
| `429` on sign-in | More than 10 sign-in attempts in a burst from one address. | Wait a minute. |

## Replies, CI triage and release notes

| You see | Why | Fix |
| --- | --- | --- |
| No reply to `@quellbot`, and `[reply] acme/api#12: @someone lacks write access; not answering` | Asking for an answer takes write, maintain or admin access. | Ask a maintainer, or set `review.allowAnyCommenter: true` on the default branch to open answers to anyone who can comment. |
| No reply to `@quellbot` and no `[reply]` line | Replies follow the pull request review switch under **Triggers**; comments from bots are ignored; the mention must use the bot's handle (`BOT_HANDLE`). | Turn review on, and mention `@<handle>`. |
| "I've reached this account's monthly budget cap, so I'm holding off until it resets or the cap is raised in the console." | A metered account is over its cap. | Raise the cap under **Usage**. |
| No triage on a failed run, and `[ci] acme/api run 123 failed but no failed job found; skipping` | No job concluded `failure` (a cancelled run, for example). | Nothing to fix. |
| No triage and no `[ci]` line | CI triage is off under **Triggers**, the workflow is not GitHub Actions, or the App is not subscribed to **Workflow run** events. | Turn it on and check the subscription. |
| No release notes, and `[release-notes] acme/api v1.0.0: release notes are off for this repository` | `releaseNotes.enabled: false` on the default branch. | Remove the key or set it to `true`. |
| No release notes, and `[release-notes] acme/api v1.0.0: no previous release; skipping notes` | Notes are drafted from the commits since the previous release; the first release has none. | Expected for a first release. |

## Still stuck

Collect the version (`/healthz` reports it), your runner backend and lane, the log lines around the problem, and your `quellbot.yml`, then follow [Support](/help/support). Remove secrets before you paste anything.

::: check
After a fix, prove it on a fresh event rather than a redelivery: open a new issue, or push a commit to a pull request, and watch the log for the line that was failing.
:::

::: trouble
**The log has nothing at all for your event.** The delivery never reached this server, or reached another instance. Check the App's webhook URL and **Recent Deliveries** first; a `202` there means quellbot received it, and the line will be in the log of the machine that answered.
:::
