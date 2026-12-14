# Changelog

All notable changes to Nisso are listed here, newest first. Dates are release dates. Each release and its installer are on [nisso-releases](https://github.com/nissohq/nisso-releases/releases). Format loosely follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

Nothing yet.

## [0.1.0] - 2026-12-14

First public release.

### What you get

- One assistant and specialist bots on your own Mac. Each bot has its own role, model, memory, skills and tools.
- Chat with a bot, attach files, see each step it takes, and approve or refuse what it asks for.
- One inbox for every approval, question and stuck task. The same inbox on your phone, with notifications, over Tailscale.
- Tasks, on a list or a board, and scheduled jobs that run on their own.
- Memory you can search, see on a map and a timeline, and correct.
- A folder of Markdown documents that you and the bots work on together.
- Small web pages and tools that a bot publishes on your Mac.
- A browser of its own for each bot that you can take over, with a vault for passwords.
- Import of agents, skills, MCP servers, memories and conversations from an existing Hermes Agent or OpenClaw install. The old install is only read.
- English and Hungarian interface.

### Experimental

- Running the bots on your own Linux server (VPS), and using two machines together. Not yet proven in real use; we know of no completed installation on a real server.
- Sharing a bot with another person. Not yet proven between two people. Both sides need Tailscale.

### Good to know

- Needs macOS 13 or later (macOS 14 or later to share bots) on Apple silicon. There is no Intel, Windows or Linux version of the app.
- The app is not notarized by Apple. On first start macOS refuses it; allow it once in System Settings, Privacy & Security, with Open Anyway. The [install guide](https://nisso.app/install) shows each step.
- Each release has `latest-nisso.json` with the SHA-256 of the `.dmg`. Compare it with `shasum -a 256 Nisso-0.1.0-arm64.dmg`.
- At first start Nisso downloads its engine, about 250 MB.
- There is no automatic way back to an older version after an update.
- There is no Slack or Gmail integration.

[Unreleased]: https://github.com/nissohq/nisso/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/nissohq/nisso-releases/releases/tag/v0.1.0
