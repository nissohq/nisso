# Security

## Reporting a problem

Please report it privately, not in an issue or a pull request:

- through GitHub: [Report a vulnerability](https://github.com/nissohq/nisso/security/advisories/new), or
- by e-mail: security@nisso.app

Tell us what an attacker can do, how to repeat it, and the version of Nisso and macOS. Please leave out real keys,
passwords and other people's data.

Nisso has a very small team. We read every report, answer as soon as we can, and tell you when the problem is fixed. If
you want, we name you in the release notes. There is no bug bounty.

## Supported versions

Only the latest release gets fixes. Nisso updates itself.

## What counts

Examples of what we want to know about:

- someone who is not the owner can reach the phone view, a server or a shared bot;
- a shared bot or its guest gets out of the limits the owner set;
- a web page, document or published app can use Nisso's own rights, or read keys or vault passwords;
- an update or an engine pack can be replaced without Nisso noticing.

Known, and not a vulnerability by itself:

- everything under [What Nisso trusts](#what-nisso-trusts);
- the macOS builds are not signed with an Apple certificate or notarized (the README explains this);
- a bot can do what its owner allowed, including running commands. A text that misleads a bot *within* those rights is a
  known weakness of language models; one that gets *around* an approval or a limit is something to report.

A problem in the engine itself belongs to
[Hermes Agent](https://github.com/NousResearch/hermes-agent/security); if you are not sure, send it to us.

## What Nisso trusts

Nisso runs with your user account's rights. Anyone who can already run programs as you can read what Nisso reads.
Nisso does not protect against that.

**Bots.** Your own bots run in the engine as you: their shell, file and MCP tools can reach what you can. Risky
commands ask first, but that is a check, not a sandbox.

**A paired phone.** A paired phone is you, away from the desk. It can read and answer every chat, approve or refuse
what bots ask for, edit tasks and scheduled jobs, change a bot's instructions, skills, memory, model and tools, and
turn already added MCP servers on or off. It can list and read files on the machine it is connected to, except
protected ones (Nisso's and the engine's data, SSH and cloud keys, key files, `.env` files, shell history); other
programs' data, such as browser profiles, is not on that list. Because it can instruct bots and approve their
commands, treat it as able to run commands on that machine. It cannot add or change API keys or saved logins, pair
other devices, install or update the app or the engine, create or delete bots, write documents through the document
editor, move Nisso to another machine, or lend bots. If you lose a phone, remove it in Settings; its access ends at once.

**A VPS that shares its setup with your Mac.** The two machines keep the same bots, so the Mac accepts bot settings,
skills, instructions, API keys and memory from the VPS. Those settings can name programs to start (MCP servers) and
approval rules, and skills can contain scripts. **Whoever controls the VPS, its root user or its hosting provider
included, can therefore make the Mac run code as you.** Pair only a server you trust as much as the Mac. Letting
it use the Mac's browser also gives it an SSH key that opens a tunnel to that browser and no command line. Shared API keys are encrypted on the way and in the sync store, but
the engine on the VPS needs them in plain text.

**A lent bot and its guest.** A guest needs an invitation, your approval, and a key that their own Nisso makes
and keeps; a guest invited over Tailscale needs their Tailscale login and a token instead. They
reach only the bots you lent and their own conversations; not your chats, other guests, your bots or the phone
interface. A lent bot works only in the folder you chose, and its commands run in a macOS sandbox without network; if
the sandbox's self-test fails, the share stops. When the share has web turned on, the guest's bot can read web pages, but
only public ones (ports 80 and 443, no local or private addresses, at most 200 pages a share a day), and never with your
paid keys. Approvals come to you, never to the guest. What this does not cover:
MCP servers you give a share run outside the sandbox with your rights; with shared memory, a guest can learn anything
the bot remembers and can teach it things your own bot will later act on; you can read a guest's conversations. If a
guest lends you their tools, the calls run on the guest's machine after the guest allows them.

**The public address for guests.** While you have a guest who joined without Tailscale, or an invitation that still works,
your Mac has a public address through Tailscale Funnel. Anyone on the internet can reach it, but only the guests' own
server answers there: not the phone interface, the engine or anything else on the Mac. Without an approved key it gives
out no chat, name or bot. It closes when the last such guest or invitation is gone (ten minutes after you revoke the last
guest), when you turn sharing off and when Nisso quits. The Mac's Tailscale name becomes publicly known and stays so.

**An old install you import.** The import looks for Hermes and OpenClaw in their usual places (`~/.hermes`,
`~/.openclaw` and its older names, or where `HERMES_HOME`, `OPENCLAW_HOME` or `OPENCLAW_STATE_DIR` point) or in the
folder you pick, and reads only such an install, with the workspaces and skills its settings name and `~/.agents/skills`.
It writes nothing there. An old Hindsight is asked over HTTP only when its address is loopback, with the key its settings
hold; whatever answers at that address is taken for it. What you bring over is trusted like your own: instructions, skills
and memories reach your bots as they are, and an MCP server is a program that runs as you. Scheduled jobs arrive switched
off, and so do MCP servers whose key is missing; a job that sent its results to a chat sends them to the app. Keys come
only when you tick that, keys of model providers never. Messaging channels such as Telegram are not part of Nisso: the
import names them, and their tokens and allowed users never come over. The phone cannot start or see an import.

**Web pages and other programs.** Nisso listens only on the machine itself; Tailscale, or on a VPS its own HTTPS
server, publishes the doors. Requests that come from a web page of another site are refused.

**Updates.** The app and engine packages are checked against an ed25519 key built into the app. The app itself is not
notarized by Apple.

**Published apps.** Small apps shown side by side in pane tabs share browser storage, so one can read another's saved
data.
