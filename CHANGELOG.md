# Changelog

All notable changes to Nisso are listed here, newest first. Dates are release dates. Each release and its installer are on [nisso-releases](https://github.com/nissohq/nisso-releases/releases). Format loosely follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

Nothing yet.

## [0.1.2] - 2026-12-15

### New features

- Share a bot with someone who has no Tailscale (experimental). Your guest needs only Nisso 0.1.1 or newer and your invite: they paste the code, you approve, and they can chat with the bot. Your own Mac still needs Tailscale, where you allow the public address (Funnel) once.
- The public address is there only while it is needed. It opens when you have a guest or a working invite, and only people you approved get in. Nothing changes for guests who joined over Tailscale.

## [0.1.1] - 2026-12-15

### Added

- Projects: one place for each piece of work. A project holds its conversations, documents, tasks, scheduled jobs and apps, with a description. Your conversation folders become projects.
- Bots know the project they work in. They get its description, and can look up its conversations, documents, tasks, job runs and apps.
- A bot can propose a project. It is created only when you approve it, and you see what would go in.
- Filter by project. In conversations, tasks, scheduled jobs and published apps. Search finds projects too.
- Projects on your phone. Start a conversation in a project, move one there, or approve a bot's proposal.
- The same projects on your Mac and your server (experimental).
- Not for you? Switch projects off in Settings. Nothing is deleted.
- The import brings tasks too. All boards of your old assistant, with their comments and attached files. Open tasks arrive paused.
- Choose a primary bot. New conversations start with it.
- Share a bot with its Hindsight memory (experimental). Shared, read-only or separate, and you see what it learnt from the guest.

### Changed

- More messages for your guests. A shared bot can have up to 2000 messages a day, or no daily limit.
- New conversations go first in Hindsight memory. They no longer wait behind imported old memories.
- Hindsight updates itself with Nisso. The new version downloads in the background and takes over at the next start. Until now only the engine was updated.

### Fixed

- Bots on a Claude subscription can be shared. Until now Nisso refused to share them.
- Settings stay in step between your Mac and your server. The sync got stuck when you deleted something on one machine and later changed it on the other. Both machines need 0.1.1 for the sync.
- Interrupted memory work continues. Hindsight could leave it unfinished after the Mac changed networks.
- Dialogs work with Reduce Motion. With this macOS setting on, the import dialog moved away when you clicked in it.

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

[Unreleased]: https://github.com/nissohq/nisso-releases/releases
[0.1.2]: https://github.com/nissohq/nisso-releases/releases/tag/v0.1.2
[0.1.1]: https://github.com/nissohq/nisso-releases/releases/tag/v0.1.1
[0.1.0]: https://github.com/nissohq/nisso-releases/releases/tag/v0.1.0
