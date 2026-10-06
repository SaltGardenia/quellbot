# Budgets and alerts

quellbot bounds what each run can do and what an account spends in a month. When something needs a person, it raises an alert in the console and, if you set up mail, sends an email. This page covers the limits, the alerts, and how to configure alert email.

## Limits on a single run

Every run happens on a throwaway runner, and the runner itself stops it at the first of these limits it reaches:

- **A time limit.** `run.timeoutMinutes` in `quellbot.yml`, 15 minutes by default, for a build; a few minutes for a plan, review, CI triage or reply. The runner holds every step to it, so a run stops on time even if the quellbot server restarts while it works.
- **A turn limit.** A build may take `MAX_MODEL_CALLS_PER_RUN` turns (model calls), 40 by default. A plan takes at most 40, and a review, CI triage, reply or labelling run at most 12.
- **A spend limit.** On an Anthropic API key, a run stops once it has spent `DEFAULT_PER_RUN_CAP_CENTS` (100 cents by default, at most 500), or a repository's lower `run.budgetCents`. The check comes between model calls, so a run can go over by the cost of its last call.

A subscription is a flat monthly price, so a run on one has no spend limit, only the time and turn limits. The Codex CLI has no turn or spend setting, so a Codex run is bounded by its time limit.

A build stopped by a limit publishes nothing and says on the issue which limit it reached. Whatever the outcome, the runner reports what the run cost; that is the cost shown on its card, and it counts toward the monthly cap.

## The monthly cap

The monthly cap holds new work once an account's spend for the calendar month reaches it. Set it under **Usage** in the console; an account that has not set one uses the deployment default, `DEFAULT_MONTHLY_CAP_CENTS` (2000 cents, so $20, and at most $200). A cap of `0` means no cap; leaving the field blank goes back to the deployment default.

It counts metered spend, so it only holds work that runs on an API key (Anthropic or OpenAI). A Claude or ChatGPT subscription is already a fixed monthly price; the console shows that spend as "subscription, not billed" and the cap does not hold it.

Once the month's metered spend reaches the cap, quellbot holds new model work of every kind: plans, builds, reviews, CI triage, replies, `/explain`, issue labels and release notes. On an issue it says so in a comment, before anything is planned; a reply says so where it was asked; reviews, CI triage, labels and release notes are skipped quietly. Runs already under way finish. The cap resets at the start of the next month, or as soon as you raise it.

::: warning The monthly cap is a soft stop
The cap is checked before work starts, so runs already in flight can take the month over it. For a guaranteed dollar ceiling, also set a spend limit with your model provider.
:::

## Alerts

quellbot raises an alert when something went wrong that a person has to know about. Alerts show on the **Alerts** page of the console, with a count in the navigation, until you dismiss them.

| Alert | When | Emailed |
|---|---|---|
| Monthly cap reached | A build was refused because the month's spend reached the cap | Yes |
| Credential needs reconnecting | A run stopped because the model credential was rejected (expired or revoked) | Yes |
| Rate limited | A run hit the model provider's rate or usage limit | No |
| Run stopped by a limit | A build hit its spend or turn limit | No |

Only the two alerts that need you to act are emailed, and each kind is sent at most once a day per account, however many runs trip it.

The runner tells quellbot when the model provider rejected the credential or rate-limited it, so those two alerts fire for every kind of run: builds, plans, reviews, CI triage, replies and labels. A review or reply that reaches its own turn or time limit raises no alert; it just posts nothing.

## Alert email

Alert email is optional and off by default. quellbot sends no other email: no welcome mail, no newsletters, no receipts. Everything else it has to say appears in the console and on GitHub.

### Where it goes

For a personal account, the email goes to the owner's verified primary GitHub address, which GitHub shares when they sign in to the console (quellbot asks for the `user:email` scope for exactly this). The **Profile** page shows the address under "Email alerts". If there is no address there, sign out and in again; a GitHub account with no verified address cannot receive alerts. An organisation has no single person to mail, so its alerts are shown in the console only.

### Set it up

Pick one way to send, set its variables on the server, and restart. When both are set, SMTP is used.

::: code-group
```bash [SMTP]
# Any mail provider or relay that speaks SMTP.
SMTP_HOST=smtp.example.com
SMTP_PORT=587                 # optional, default 587
SMTP_USER=quellbot@example.com
SMTP_PASSWORD=...
MAIL_FROM="quellbot <quellbot@example.com>"
# SMTP_SECURE=true            # TLS from the first byte; implied by port 465
# MAIL_REPLY_TO=ops@example.com
```
```bash [Resend]
RESEND_API_KEY=re_...
MAIL_FROM="quellbot <quellbot@example.com>"   # a sender on a domain you verified in Resend
# MAIL_REPLY_TO=ops@example.com
```
:::

| Variable | Needed for | Meaning |
|---|---|---|
| `SMTP_HOST` | SMTP | The mail server. Setting it turns SMTP on. |
| `SMTP_PORT` | SMTP, optional | Default `587`. Port `465` means TLS from the first byte. |
| `SMTP_SECURE` | SMTP, optional | `true` for TLS from the first byte on another port, `false` to use STARTTLS even on 465. |
| `SMTP_USER`, `SMTP_PASSWORD` | SMTP, optional | Login for the server. Leave both unset for a relay that needs none. |
| `RESEND_API_KEY` | Resend | A Resend API key. Setting it (without `SMTP_HOST`) turns Resend on. |
| `MAIL_FROM` | Both | The sender. With SMTP it defaults to `SMTP_USER` when that is an email address; with Resend it defaults to Resend's test sender, which only delivers to your own Resend account. |
| `MAIL_REPLY_TO` | Optional | Where replies go. |

How the SMTP client handles TLS:

- On port 465, or with `SMTP_SECURE=true`, the connection is encrypted from the start.
- Otherwise quellbot upgrades with STARTTLS whenever the server offers it.
- With a login set, quellbot refuses to send the password to a server that offers no TLS, and the alert is not sent. Without a login (a relay on the same host or private network) it sends in plain text.
- Server certificates are always verified: the chain must be trusted and the certificate must name `SMTP_HOST`. Neither check can be switched off.

It logs in with `AUTH PLAIN` or `AUTH LOGIN`, which is what common providers offer. Addresses must be plain ASCII. Providers that only accept OAuth logins for SMTP are not supported; use an app password or Resend.

### Check it worked

The server logs one line at boot saying whether alert email is on:

```text
  alert email: on, SMTP via smtp.example.com:587, from quellbot <quellbot@example.com>
```

or why it is off:

```text
  alert email: off (set SMTP_HOST or RESEND_API_KEY to send alert mail)
```

To see a real alert arrive, take an account that runs on an API key and has some spend this month, set its monthly cap under **Usage** to `0.01`, then trigger a run on an issue. The run is refused, the alert appears in the console, and the email follows. Put the cap back afterwards.

::: details Troubleshooting
- **The boot line says off although `SMTP_HOST` is set.** `MAIL_FROM` is missing and `SMTP_USER` is not an email address. Set `MAIL_FROM`.
- **The server will not start and names `SMTP_PORT` or `SMTP_SECURE`.** The port must be a number between 1 and 65535, and `SMTP_SECURE` must be `true` or `false`.
- **The alert shows in the console but no email arrives.** Look for a `[notify]` line in the server log; failed sends are logged with the mail server's reply. Check that the Profile page shows an address, and that the same alert was not already emailed in the last 24 hours.
- **"offers no TLS, so quellbot will not send it the password".** The server did not offer STARTTLS. Use the provider's TLS port (usually 465 with `SMTP_SECURE=true`, or 587).
- **Resend returns "domain not verified".** `MAIL_FROM` must use a domain you verified in Resend.
:::
