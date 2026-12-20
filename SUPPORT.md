# Getting help

quellbot is free, open-source software maintained by volunteers. Help happens
in the open on GitHub, where the answer can help the next person too.

## Start with the docs

Most setup problems are covered in the documentation in [`docs/`](docs/):

- [Troubleshooting](docs/help/troubleshooting.md) lists common symptoms and
  their fixes.
- [FAQ](docs/help/faq.md) answers the questions people ask most.
- [Limitations](docs/understand/limitations.md) says what quellbot does not do
  yet.

## Ask a question

Use [GitHub Discussions](https://github.com/abdulmunimjemal/quellbot/discussions)
for questions, setup help, ideas and "is this expected?" conversations. Search
first; someone may have asked already.

## Report a bug

Open a [bug report](https://github.com/abdulmunimjemal/quellbot/issues/new/choose)
when quellbot does something wrong: a run fails that should succeed, a review
lands on the wrong lines, the console shows an error. The form asks for what
we need to reproduce it:

- **The quellbot version** (the release tag or commit you deployed).
- **Your runner:** Fly or Docker.
- **Your lane:** Claude or Codex, and the model if you changed it.
- **What you did, what you expected, and what happened**, step by step.
- **Logs** from the control plane and, if the run got that far, the runner.
  Remove secrets before pasting: API keys (`sk-ant-...`, `sk-...`), GitHub
  tokens (`ghp_...`, `ghs_...`, `github_pat_...`), subscription tokens, your
  webhook secret, your `SECRET_KEY` and your database URL. quellbot redacts
  secret-shaped strings from its own logs, but check anyway.
- **Your `.github/quellbot.yml`**, if the problem involves a repository.

One problem per issue, please. Feature ideas go through the
[feature request](https://github.com/abdulmunimjemal/quellbot/issues/new/choose)
form, or start as a Discussion if they need shaping.

## Security problems

Never report a vulnerability in an issue or a Discussion. Follow
[SECURITY.md](SECURITY.md) and use GitHub's private
[Report a vulnerability](https://github.com/abdulmunimjemal/quellbot/security/advisories/new)
form.

## Contact

Use GitHub for everything: Discussions for questions, issues for bugs and
feature requests. There is no chat channel, and no support by email for servers
you run yourself.

The one exception is an account on the hosted version at console.quellbot.dev.
For a question about its data, or to have it deleted, write to
support@quellbot.dev.

For anything that must stay private, such as a security report or a
[Code of Conduct](CODE_OF_CONDUCT.md) concern, contact the maintainer,
[@abdulmunimjemal](https://github.com/abdulmunimjemal), privately through
GitHub's
[Report a vulnerability](https://github.com/abdulmunimjemal/quellbot/security/advisories/new)
form. It opens a draft advisory that only the repository's maintainers can
see. For a conduct report, start the title with "Conduct:" so it is handled as
one.

If your concern is about the maintainer, or you would rather not go through
the project at all, report it to GitHub instead with
[Report abuse](https://docs.github.com/en/communities/maintaining-your-safety-on-github/reporting-abuse-or-spam)
on the comment, issue or profile involved. GitHub's own staff review those
reports, independently of this project.

## No paid support

There is no paid support, no support contract and no service-level agreement.
Answers come from the maintainers and the community when they have time. If
you need guaranteed response times for your deployment, plan to run and debug
it yourself; the [code tour](docs/contribute/code-tour.md) is a good place to
start reading.
