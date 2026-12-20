# How quellbot compares

Several good tools review pull requests with AI. This page sets quellbot next to four of them, using only what each project says about itself, so you can pick the one that fits. We make quellbot, so check the sources.

Everything here was read on **20 December 2026** from the pages linked under [Sources](#sources). "Not documented" means we did not find it on those pages. It does not mean the tool cannot do it. If something is wrong or out of date, [tell us](https://github.com/abdulmunimjemal/quellbot/issues/new/choose).

## Which one to choose

- **You use GitLab, Bitbucket or Azure DevOps:** PR-Agent, Kodus or CodeRabbit. quellbot works with GitHub only.
- **You want to start in minutes and run no server:** CodeRabbit or GitHub Copilot. The hosted version of quellbot is by invitation.
- **You want the lightest open-source reviewer:** PR-Agent runs as a single GitHub Action, with no server or database.
- **You want to choose among many models, or host a reviewer with a paid support plan:** Kodus. quellbot supports Claude and OpenAI models only and has no paid support.
- **You already pay for GitHub Copilot:** its review is built in, and there is nothing to install.
- **You use GitHub, want to run the whole thing yourself, and want to use a Claude or ChatGPT subscription you already have:** that is what quellbot is made for. It is young, at version 0.11, so read the [known limitations](/understand/limitations) first.

## Side by side

| | quellbot | PR-Agent | Kodus | CodeRabbit | GitHub Copilot |
| --- | --- | --- | --- | --- | --- |
| **Licence** | AGPL-3.0, all of it | MIT | AGPL-3.0, with some files under a separate enterprise licence | A commercial service | A commercial service |
| **Run it yourself** | Yes | Yes | Yes | Enterprise customers with 500 or more seats | Not documented. Its review can use your own Actions runners |
| **Hosted by the maker** | By invitation | Not documented | Yes | Yes | Yes |
| **Where your code is** | GitHub | GitHub, GitLab, Bitbucket, Azure DevOps, Gitea | GitHub, GitLab, Bitbucket, Azure DevOps, Forgejo | GitHub, GitLab, Azure DevOps, Bitbucket | GitHub, and Azure DevOps for reviews |
| **Model** | Claude or OpenAI, by subscription or API key | Your own API key | Your own key, many providers | Theirs. Your own when self-hosted | Theirs |
| **Price of the tool** | Free | Free | Free to self-host. Teams is $10 per developer a month | By usage, with free reviews for public repositories | Free to $100 a month for one person, $19 or $39 per seat for a company. Reviews use credits |
| **Reviews with suggested fixes** | Yes | Yes | Yes | Yes | Yes |
| **Helps with failed CI** | Explains it in a comment | Not documented | Not documented | Can write a fix | Can work on a fix |
| **Turns a request into a pull request** | Yes, from an issue | Not documented | Not documented | Yes, in beta | Yes |

Prices leave out what you pay a model provider when you bring your own account, and quellbot's own [server costs](/deploy/fly#costs).

## What we do not claim

Other tools also write code from a request, and others also leave the merge to you. We have not tested these tools against each other. Our [benchmark page](/understand/benchmark) has our own small run and older results Alibaba published for two other tools. The samples differ, so it is not a ranking.

## Sources

- **quellbot:** [licence](https://github.com/abdulmunimjemal/quellbot/blob/main/LICENSE), [models](/connect/models), [limitations](/understand/limitations)
- **PR-Agent:** [README](https://github.com/The-PR-Agent/pr-agent#readme). It was started by Qodo and is now maintained by its community. Qodo's own product is separate and is not compared here.
- **Kodus:** [README and plan table](https://github.com/kodustech/kodus-ai#readme), [licence](https://github.com/kodustech/kodus-ai/blob/main/license.md), [documentation index](https://docs.kodus.io/llms.txt)
- **CodeRabbit:** [pricing](https://www.coderabbit.ai/pricing), [self-hosting](https://docs.coderabbit.ai/self-hosted/overview), [Coding Agent](https://docs.coderabbit.ai/code/index)
- **GitHub Copilot:** [code review](https://docs.github.com/en/copilot/concepts/agent-capabilities/agent-powered-workflows-and-operations/code-review), [Copilot on GitHub](https://docs.github.com/en/copilot/concepts/copilot-surfaces/copilot-on-github), [plans](https://docs.github.com/en/copilot/get-started/plans)
