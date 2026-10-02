# Create the GitHub App

quellbot talks to GitHub as a GitHub App that you own. This page walks through creating it from the app manifest in one click, which permissions and events it asks for and why each one is needed, and where the App ID, private key and webhook secret go afterwards.

## Who your instance serves

One quellbot instance serves one team. Every GitHub user or organisation the App is installed on becomes an **installation account** with its own settings, but the server only works for the accounts it serves:

- Set `ALLOWED_OWNERS` to a comma-separated list of the organisation and user logins to serve, for example `ALLOWED_OWNERS=acme,acme-labs,octocat`. Case does not matter.
- Leave it unset and the instance serves only the account that owns the GitHub App, which the server reads from the App's own metadata at boot. That is right for an App registered under your organisation and installed only there.

The boot log names the accounts being served. A webhook from an installation whose owner is not served is answered, logged with the owner's login, and ignored: nothing runs there. Making the App private (installable only on the account that owns it) is still the simplest way to stop strangers installing it; `ALLOWED_OWNERS` is what makes the server itself refuse them.

## Sign-in for your team

People sign in to the console with GitHub OAuth. Use the App's own client ID and a client secret generated on the App's page (`GITHUB_APP_CLIENT_ID` and `GITHUB_OAUTH_CLIENT_SECRET`), or a separate OAuth app (`GITHUB_OAUTH_CLIENT_ID`). Either way the callback URL is `https://<your server>/auth/github/callback`.

Who may sign in follows from the served accounts:

| Account | Who can sign in | What the App needs |
| --- | --- | --- |
| An organisation | Any member of the organisation | Installed on the organisation, with the organisation permission **Members: read** |
| A personal account | Its owner | Nothing more; the owner can sign in before installing |

quellbot checks organisation membership with the installation's own token (`GET /orgs/{org}/members/{user}`), so it never stores a person's GitHub token, and checks again every five minutes. If the App lacks **Members: read**, no member of that organisation can sign in and the server log says why; add the permission on the App's settings page and accept the change on the organisation's installation.
