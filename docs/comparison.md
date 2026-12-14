# Nisso compared with Hermes Agent, OpenClaw, Claude Desktop and ChatGPT agent

Everything below is checked against each project's own repository or help pages on 2026-12-14. These products change fast, so the date matters. Nisso is made by the people who wrote this page, which is a reason to read the sources yourself. Not affiliated with Nous Research, OpenClaw, Anthropic or OpenAI; product names are used only to name their products.

## The short version

- **Nisso** is a Mac app with a window for a team of AI bots, an approval inbox, tasks, scheduled jobs and memory. Free, Apache-2.0, early release (0.1.0).
- **Hermes Agent** and **OpenClaw** are mature, widely used open-source agents that live mostly in a terminal and in chat apps. If you are happy there, Nisso gives you little extra yet.
- **Claude Desktop (Claude Cowork)** and **ChatGPT agent** are closed, hosted products. One is paid and cloud-based, the other no longer exists under that name.

## Side by side

| | Nisso | Hermes Agent | OpenClaw | Claude Desktop (Cowork) | ChatGPT agent |
|---|---|---|---|---|---|
| What it is | Mac app for a team of AI bots | CLI/TUI agent with a messaging gateway (Telegram, Discord, Slack, WhatsApp, Signal) | Personal assistant with a gateway and 20+ chat channels | Closed, hosted agent for knowledge work | Closed, hosted agent |
| Licence | Apache-2.0 | MIT | MIT | Closed source | Closed source |
| Price | Free. You pay your model provider. | Software is free. The site also advertises a hosted option (price not checked). | Free | Paid plans only: Pro $20/month ($17 billed yearly), Max from $100/month (as of 2026-12-14) | Discontinued, see below |
| Runs on | Your Mac | Linux, macOS, WSL2, native Windows, Android (Termux) | macOS (menu-bar companion app), iOS, Android, Windows, Linux | Anthropic's cloud for new tasks on Pro/Max/Ultra since 2026-10-06; apps for macOS, Windows, Linux (beta), web, mobile | OpenAI's cloud |
| Main interface | Native window: chat, bots, inbox, board, memory view | Terminal and chat apps | Chat apps and a gateway; macOS menu-bar app | Desktop app, web, mobile | ChatGPT |
| Your data | Chats, memory and documents stay on your Mac (or your own server). What bots read goes to your model provider. | Not checked in detail | Not checked in detail | Tasks run in the cloud | Tasks run in the cloud |
| Telemetry / account | No account, no telemetry. Checks GitHub for updates; the engine makes a few listed background requests. | Not checked | Daily update check on by default | Paid plan required (see Price) | Not checked |
| GitHub stars (2026-12-14) | 0 (repo created that day) | 272,016 | 396,145 | n/a | n/a |
| Maturity | v0.1.0, first public release | Established | Established | Product of a large company | Replaced |

Sources: Nisso: [README](https://github.com/nissohq/nisso) and [release v0.1.0](https://github.com/nissohq/nisso-releases/releases/tag/v0.1.0). Hermes Agent: [repository](https://github.com/NousResearch/hermes-agent), [LICENSE](https://raw.githubusercontent.com/NousResearch/hermes-agent/main/LICENSE), [site](https://hermes-agent.nousresearch.com/). OpenClaw: [repository](https://github.com/openclaw/openclaw), [platforms](https://docs.openclaw.ai/platforms). Claude Cowork: [Anthropic help: get started](https://support.claude.com/en/articles/13345190-get-started-with-claude-cowork), [web, desktop and mobile](https://support.claude.com/en/articles/15520349-use-claude-cowork-on-web-desktop-and-mobile), [pricing](https://claude.com/pricing). ChatGPT agent: [OpenAI help](https://help.openai.com/en/articles/11752874-chatgpt-agent).

## Where Nisso is the better fit

- **You want a window, not a terminal.** Nisso shows every bot, every step it takes, and every approval or question in one inbox. Hermes Agent and OpenClaw are built around the terminal and chat apps. (This is our reading of their documentation, not a feature test.)
- **You want the work to stay on your computer.** Nisso keeps chats, memory and documents on your Mac. Claude Cowork moved new tasks on Pro, Max and Ultra to Anthropic's cloud on 2026-10-06, and the "only on your computer" option went away.
- **You want no account and no fee to the app maker.** Nisso needs no account and does not charge. You pay your model provider, by API key or by a subscription you already have.
- **You already use Hermes Agent or OpenClaw and want a graphical front end.** Nisso reads an existing install (agents, skills, MCP servers, memories, conversations) and leaves it unchanged.

## Where Nisso is the weaker choice

- **Platform.** Nisso runs only on Macs with Apple silicon and macOS 13 or later. No Intel, no Windows, no Linux desktop app. Hermes Agent and OpenClaw run on far more systems, and OpenClaw has apps for iOS and Android.
- **Chat channels.** OpenClaw lists 20+ channels, Hermes Agent several. Nisso names Telegram and says other channels are possible, but has no Slack or Gmail integration yet.
- **Age.** Nisso 0.1.0 was published on 2026-12-14. Hermes Agent and OpenClaw have been public for over a year and have 272,016 and 396,145 GitHub stars. Stars are not quality, but they do mean more people have found the bugs.
- **Install.** The app is not notarized by Apple. macOS refuses the first start and you allow it once in System Settings. You can check the SHA-256 of the download or build it yourself.
- **Experimental parts.** Running the bots on your own Linux server (VPS) and sharing a bot with another person are new and not proven in real use. Both need care and backups.
- **Claude subscription.** Nisso can use a Claude subscription, but Anthropic's terms restrict that for third-party apps, so it may stop working or affect your Claude account. An API key avoids the question.
- **Hosted convenience.** If you want something that works from any browser with no install, Claude Cowork and ChatGPT's hosted products do that and Nisso does not.

## Pick by situation

| If you... | Choose |
|---|---|
| live in the terminal and like it | Hermes Agent or OpenClaw |
| need many chat channels or non-Mac devices | OpenClaw |
| want a Mac window, an approval inbox and scheduled bots, and accept an early release | Nisso |
| want hosted, no install, and pay monthly | Claude Cowork or ChatGPT's hosted products |
| use Hermes Agent or OpenClaw today and want to try a window on top | Nisso, with the import, keeping your old install |

## About ChatGPT agent

OpenAI's help page says ChatGPT agent is no longer available; its successor is ChatGPT Work, available on Free and Go in a limited form, on Plus at $20 and on Pro from $100 (third-party price summary, checked 2026-11-27; see OpenAI's pricing page before you rely on it). We compare with the replacement only in the table's last column and do not claim features of it beyond that.

## What we could not check

- Hermes Desktop: Hermes Agent's README mentions a "Hermes Desktop" product. We have not looked at its features, so we make no claim about how it differs from Nisso.
- The price of Hermes Agent's hosted option.
- Claude and ChatGPT prices from the vendors' full price tables (search results were partial; the $20 and $100 tiers are confirmed, the top Claude tier name is from a third party).
- How Hermes Agent and OpenClaw handle your data in detail.

If something here is wrong, open an [issue](https://github.com/nissohq/nisso/issues) and we will fix it.
