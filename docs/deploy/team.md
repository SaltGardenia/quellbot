# Manage your team

quellbot has no user list of its own. Who can sign in, and who can start work, both follow GitHub, so you manage people where you already do: in your GitHub organisation and on your repositories. This page covers adding and removing people, serving more than one organisation, and choosing which repositories quellbot works in.

## The short version

| You want to | Do this |
| --- | --- |
| Let a teammate into the console | Add them to your GitHub organisation. They sign in with GitHub; there is nothing to send them but the address. |
| Take someone's access away | Remove them from the organisation. The console stops letting them in within about five minutes. |
| Let someone start a plan or a build | Give them **write** access (or maintain, or admin) to the repository. |
| Serve a second organisation | Add it to `ALLOWED_OWNERS` and install the App there. |
| Keep quellbot out of a repository | Leave it out of the App's installation, or disable it under **Repositories** in the console. |

## Two separate permissions

**Console access** comes from organisation membership. Any member of an organisation your instance serves can sign in, once the App is installed there with the **Members: read** permission. An outside collaborator on a repository is not a member, so they cannot sign in. On a personal account, only its owner can.

**Starting work** comes from the repository. A plan or a build needs write access there, and so does asking for a `/review`, an `/explain` or an answer, unless the repository sets [`review.allowAnyCommenter`](/configure/quellbot-yml). Someone can have one permission without the other: an outside collaborator with write access can comment `/build` but never sees the console.

::: warning There are no roles inside the console
Every organisation member who signs in can change everything for that organisation: the model credential, the runner, the budget, the triggers and the repository settings. quellbot has no admin, member or viewer levels today. If that is too open, run the App from a GitHub organisation that holds only the people who should manage it.
:::

## Set up an organisation

1. Create the App with your organisation as the owner, not your own account. See [Create the GitHub App](/deploy/github-app).
2. Install it on the organisation and pick the repositories.
3. Ask a teammate to open your `PUBLIC_URL` and press **Continue with GitHub**.

They land on the same account you see, with the same settings, runs and alerts. One person connects a model and a runner, and everyone uses them.

::: tip Whose subscription is it?
A Claude or ChatGPT subscription you connect belongs to a person, even though the whole team's runs use it. For a team, an API key with a spend limit is easier to hand over. Check that your provider's terms allow the use you have in mind.
:::

## More than one organisation

One instance can serve several GitHub accounts that trust each other, for example a company's two organisations:

```ini
ALLOWED_OWNERS=acme,acme-labs
```

A private App installs only on the account that owns it, so make the App public on its settings page first (**Advanced, Make public**). Anyone can then install it, but your server ignores every account that is not on the list. See [Who your instance serves](/deploy/github-app#who-your-instance-serves).

Each account keeps its own settings, credentials, budget and runs. Someone who belongs to both switches between them with the **Account** picker.

::: warning Accounts share what the server provides
If the server has its own `MODEL_CREDENTIAL` or Fly runner, every account on the list can use it when it has not connected its own. Only list accounts you are happy to pay for, or leave those settings unset so that each account has to bring its own.
:::

## When someone leaves

1. Remove them from the GitHub organisation.
2. If the model credential or the Fly token was theirs, connect a new one under **Connections**. The old one keeps working for the team until it is replaced or revoked.
3. If they could read the server's environment, rotate what they could see: the App's private key, the webhook secret and the database password. Do not change `SECRET_KEY` without a plan, because every stored credential becomes unreadable.

::: check
1. A teammate who is an organisation member signs in and sees the same runs as you.
2. Someone outside the organisation signs in with GitHub and gets **No access to this quellbot**.
3. `quellbot doctor` shows **PASS** for **Served accounts**.
:::

::: trouble
**A member gets "No access to this quellbot".** The organisation is not served, the App is not installed on it, or the App lacks **Members: read**. The [console page](/use/console) lists each cause.

**Someone you removed can still get in.** Membership is remembered for five minutes. After that their next click is refused.
:::
