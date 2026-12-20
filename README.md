# Nisso: a free, open-source, self-hosted AI agent app for Mac

Nisso is a self-hosted AI agent app for macOS: a team of AI bots that works on your own computer. You talk to them, give them tasks and scheduled jobs, and they ask you when something needs your decision.

[![Latest release](https://img.shields.io/github/v/release/nissohq/nisso-releases?label=release)](https://github.com/nissohq/nisso-releases/releases/latest)
[![Licence: Apache-2.0](https://img.shields.io/github/license/nissohq/nisso)](LICENSE)
![macOS 13+](https://img.shields.io/badge/macOS-13%2B-black)
![Apple silicon](https://img.shields.io/badge/Apple%20silicon-only-black)
[![Downloads](https://img.shields.io/github/downloads/nissohq/nisso-releases/total)](https://github.com/nissohq/nisso-releases/releases)

**[Download Nisso 0.1.4 for Mac (.dmg, about 124 MB)](https://github.com/nissohq/nisso-releases/releases/latest)**
macOS 13 or later, Apple silicon. [Install guide](https://nisso.app/install) · [Website](https://nisso.app)

Free, open source, no account, no telemetry. The app checks GitHub for updates, and a few other background requests are listed under [Privacy](#privacy). You pay your model provider for what the bots use, never Nisso.

<picture>
  <source media="(prefers-color-scheme: light)" srcset=".github/images/home-light.png">
  <img src=".github/images/home.png" alt="The Nisso home page: recent conversations, what the bots finished, and two things waiting for approval">
</picture>

Nisso is an early release. It is developed by a very small team and things still change. Please read
[What is experimental](#what-is-experimental) before you rely on it.

## What it does

- **Bots.** Each bot has its own role, model, memory, skills and tools. Start from a template or describe your own.
- **Chat.** Talk to a bot, attach files, see each step it takes, and approve or refuse what it asks for, on the Mac or
  on your phone.
- **Needs you.** One inbox for every approval, question and stuck task.
- **Tasks and scheduled jobs.** Give a bot a task and follow it on a list or a board, or let it run every morning.
- **Memory.** Bots remember what matters. You can search it, see it on a map and a timeline, and correct the notes.
- **Documents.** Choose a folder of Markdown files; you and the bots work on the same documents.
- **Published apps.** A bot can publish a small web page or tool on your Mac. You open it in Nisso or install it as a
  desktop app.
- **Browser and vault.** A bot can use a browser of its own, and you can take it over, for example to sign in. Passwords
  are kept in a vault and given out bot by bot.
- **Phone.** The same bots and inbox on your phone, with notifications, over [Tailscale](https://tailscale.com).
- **Server (VPS), experimental.** Run the bots on your own Linux server so that they also work while the Mac is asleep. The Mac
  connects over HTTPS with device pairing, or over Tailscale.
- **Sharing, experimental.** Lend a bot to another person who uses Nisso, with limits you set.
- **Import.** Bring your agents, skills, MCP servers, memories and conversations over from Hermes or OpenClaw, and
  your tasks from Hermes. The old install is only read.

The app is in English and Hungarian.

| | |
|---|---|
| ![A chat where a bot compares two weeks of sales in a table](.github/images/chat.png) | ![The Bots page: five bots, three of them working](.github/images/bots.png) |
| A chat with a bot | The team |
| ![The scheduled jobs of each bot, with the last and next run](.github/images/scheduled-jobs.png) | ![The memory view: a searchable list of what a bot remembers](.github/images/memory.png) |
| Scheduled jobs | What a bot remembers |
| ![Three small apps the bots published](.github/images/published-apps.png) | <img src=".github/images/phone.png" width="260" alt="The inbox on a phone: two items waiting for approval"> |
| Published apps | On the phone |

The pictures show the real app with invented data.

## Coming from Hermes Agent or OpenClaw?

Nisso can read an existing Hermes Agent or OpenClaw install on your Mac and bring over:

- your agents,
- skills,
- MCP servers,
- memories and conversations.

The old install is only read, never changed, so you can keep it and compare. Nisso looks in the usual place, or in a folder you pick. Keys of MCP servers come over only if you tick that box; keys of model providers never do. Messaging channels such as Telegram do not come over: Nisso has none, and its phone app takes their place.

What you get on top: one window with every bot, an inbox for approvals and questions, tasks and scheduled jobs, and a memory you can search and correct. What you give up for now: Nisso runs on Apple silicon Macs only, has no Windows or Linux desktop app, and, unlike OpenClaw, has no chat channels such as Telegram or WhatsApp: you reach your bots in the app and on your phone. See the [comparison with OpenClaw](https://nisso.app/alternatives/openclaw) for the details, including where OpenClaw is the better choice.

Look through what came over before you rely on it. Nisso is an early release.

## Requirements

- A Mac with Apple Silicon and macOS 13 or later (macOS 14 or later to share bots with other people). There is no
  Intel, Windows or Linux version of the app.
- A few gigabytes of free disk space. At first start Nisso downloads its engine (about 250 MB).
- Access to a language model:
  - **an API key** from Anthropic, OpenAI, OpenRouter or another provider the engine supports;
  - a ChatGPT subscription;
  - a Claude subscription, see below.

The provider charges you for use; Nisso does not.

**About the Claude subscription.** It runs through the official Claude Code with your own sign-in. Nisso is not affiliated
with or endorsed by Anthropic, and [Anthropic's terms](https://code.claude.com/docs/en/legal-and-compliance) restrict the
use of subscription plans through third-party apps. It may therefore stop working or affect your Claude account. The
alternative is an API key.

## Install

1. Download the `.dmg` from the [latest release](https://github.com/nissohq/nisso-releases/releases/latest), open it and drag Nisso into
   Applications.
2. Open Nisso. **macOS will refuse the first time**, because the app is not signed with an Apple developer certificate
   and Apple has not checked it (it is not notarized). To open it anyway:
   - **macOS 15 or later:** close the warning, open **System Settings › Privacy & Security**, scroll down to the message
     about Nisso and click **Open Anyway**.
   - **macOS 13 and 14:** Control-click Nisso in Applications, choose **Open**, then **Open** again.

You only do this once. Do it only if you trust where the file came from: without notarization, macOS cannot tell you
who built it. Each release contains `latest-nisso.json` with the SHA-256 of the `.dmg`; compare it with
`shasum -a 256 Nisso-*.dmg`. If you would rather not trust our build, [build it yourself](#build-from-source).

After that Nisso updates itself from GitHub: it downloads a new version in the background and asks before it restarts.
It checks every update and engine pack before installing it and refuses one that fails the check. There is no automatic
way back to an older version.

## What is experimental

- **Server (VPS) and using two machines together.** New, and not yet proven in real use: we know of no completed
  installation on a real server. Needs Ubuntu 24.04 or Debian 12 or later, 4 GB of memory and 20 GB of disk. Keep a
  backup.
- **Sharing a bot with another person.** New, and not yet proven in real use between two people. Your
  Mac needs Tailscale with Funnel allowed; the guest needs only Nisso. While you have a guest or an open invite, your Mac
  has a public address for them. A shared bot runs its commands in a macOS sandbox, but treat it as a way to work with
  people you trust, not as protection against an attacker.

Bots can make mistakes, and they can run commands and change files on your Mac. Text from a web page, an e-mail or a
document can try to mislead them. Look at what you approve, and keep backups.

## FAQ

**Is Nisso free?** Yes. It is open source under Apache-2.0. You pay your AI model provider for what your bots use, through your own API key or subscription.

**Does it run on an Intel Mac, Windows or Linux?** No. Nisso needs a Mac with Apple silicon and macOS 13 or later.

**Do I need an API key?** You need access to a language model: an API key (Anthropic, OpenAI, OpenRouter and others) or a ChatGPT or Claude subscription. Anthropic's terms restrict using a Claude subscription through third-party apps, so an API key is the safer choice.

**Why does macOS warn me when I open it?** The app is not notarized by Apple. You confirm the first start once; the [Install](#install) section shows how, and each release has a SHA-256 you can compare.

**Is everything stable?** No. Running the bots on your own server (VPS) and sharing a bot with another person are experimental. See [What is experimental](#what-is-experimental).

## Privacy

- Your conversations, memory, documents and settings stay on your Mac, or on your own server if you set one up.
- What you write, and what a bot reads for a task, goes to the model provider you chose.
- Nisso itself has no telemetry, no analytics and no account.
- The engine also makes a few requests of its own. They contain no chats, keys or names; as with any web request, the
  other side sees your IP address.
  - [models.dev](https://models.dev): public model sizes and prices.
  - The engine's maker, Nous Research: a public list of add-ons, at start.
  - Nous Research and OpenRouter: public model data, when you open the list of all providers, for example at first
    setup. With OpenRouter set up, also in normal use.
- If you bring agents over from Hermes or OpenClaw, Nisso reads that install on your Mac: in its usual place, or in the
  folder you pick. An old Hindsight memory is read from its server on this Mac (a loopback address) only. Keys of MCP
  servers come over only if you tick that; keys of model providers never do. The token of a messaging channel such as
  Telegram never comes over.
- Nisso contacts GitHub for updates and for the engine, and the services you turn on: Tailscale, Let's Encrypt for a
  server's certificate, and your phone maker's push service for notifications.

## Build from source

You need macOS on Apple Silicon, the Xcode command line tools, Node.js 22 and pnpm 10.

```sh
git clone https://github.com/nissohq/nisso.git
cd nisso/app
pnpm install
pnpm test         # all tests of the app
pnpm typecheck
pnpm dist:local   # builds release/mac-arm64/Nisso.app
```

[CONTRIBUTING.md](CONTRIBUTING.md) explains how to run the app while you work on it.

## Help

- Found a bug or have an idea: open an [issue](https://github.com/nissohq/nisso/issues).
- Security problems: see [SECURITY.md](SECURITY.md). Please do not open an issue for them.
- Anything else: hello@nisso.app

## Licence

Nisso is licensed under the [Apache License 2.0](LICENSE). [NOTICE](NOTICE) lists the main third-party parts; the app contains the full list in `THIRD_PARTY_NOTICES.txt`. Product names and logos of other companies belong to them and are used only to name their services.
