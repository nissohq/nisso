# Changelog

All notable changes to Nisso are listed here, newest first. Dates are release dates. Each release and its installer are on [nisso-releases](https://github.com/nissohq/nisso-releases/releases). Format loosely follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

Nothing yet.

## [0.1.6] - 2026-12-23

### New features

- Hindsight memory works on the VPS too, and you choose where it lives. Both machines hold every memory and stay in sync by themselves. When you add a VPS, and later in Settings › Home, you decide which machine works up the new ones; the two get in sync before a move. When they cannot reach each other, both go on remembering, and new memories wait for the connection.
- Bots on the VPS get a browser of their own. It runs on the server without a window, so browser work goes on while the Mac sleeps. Your sign-ins are not copied to it: for what needs your account, a bot can still use the Mac's browser.
- Your bots can work with DeepSeek, Kimi and Google Gemini models too. All you need is an API key: in the first setup, or later under Model in Settings and on the bot's own page, with "Add a provider".
- Your bots can use a model that runs on your own Mac, with no account or key. Nisso finds Ollama and LM Studio and shows which models are large enough for a bot. You can also enter another server's address. A local model works only on the Mac, not on the VPS.
- You can sign in with your Claude subscription on the VPS too. One press installs Claude Code on the server and opens the sign-in in your Mac's browser. Until now that took the command line.
- You decide what a new VPS starts with. Nisso first asks whether you want the same as on your Mac or a start from scratch. The second is a separate, empty Nisso with its own bots, keys and memory, set up on the VPS's page: assistant, model, team members, phone.
- Switching to the VPS shows the same Nisso as on the Mac. Until now the phone page opened beside the sidebar. Everything is there now: conversations, creating and deleting bots, documents, settings. Under Settings › Model you can connect your Claude and ChatGPT subscriptions, any provider's key or a model of your own on the VPS too.
- The VPS updates by itself after the Mac. When Nisso updates on your Mac, the VPS gets the new version too, as soon as no bot is working there. You are told if it keeps failing. Only the first such update has to be started by you, under Settings › Home.
- One "Needs you" for all your machines. On the Mac the VPS's items are in the list, the edge tab and the menu bar too, with the machine's name; one click takes you to the right machine. The Mac also notifies you about new items on the VPS.
- Your documents and published apps are on both the Mac and the VPS. When the VPS is the same as your Mac, Nisso copies the documents folder and the apps with all their versions both ways, together with their project. When you change the same file on both machines, both versions stay and I tell you. What you delete on one machine goes to the Trash on the other.
- Published apps work on the VPS too. They open in a tab on the VPS's own pages, and the bots of a VPS that was set up from scratch can publish them. An app's live data shows on both machines, as long as the machine where the bot published it is on.
- You also see the tasks and conversations of your other machine. They are at the top of the Tasks and Conversations pages under that machine's name; a click opens them there.
- Bots on the VPS can ask you questions and send you messages too. Their question appears in "Needs you" on the Mac and on the phone, with the machine's name, and your answer goes back to the bot. They can publish apps as well.

### Improvements

- One restart is enough for an update. Nisso downloads the engine and the memory packs a new version needs together with it, and says it is ready only when everything is there. If the engine cannot be downloaded at that moment, it tells you, and lets you know when one more restart is needed.
- A bot closes its browser tabs when it is done. A minute after it finishes, the tabs it opened in its own browser close. If it asked you something, they stay for half an hour. The same goes for scheduled jobs and the board's cards. Tabs you opened, or went on using after the bot, stay open, and sign-ins are kept.
- The page for pairing a phone is clearer. It says step by step where to get a code, shows its own address as a QR code on a computer, and tells you what to do when your Mac cannot sign in to the VPS. In Settings › Home the link is now there next to the code and the QR code, ready to copy.
- Everything the VPS needs is on one page. Pick the VPS in the machine switcher, and under "Connection and settings" on the left you can connect your Mac, sign in to Claude, pair your phone and choose where the memory lives. The bar at the top is gone: the sidebar shows which machine you see.

### Bug fixes

- Your Mac remembers what you allowed Nisso to do. Until now it asked again for the microphone, folders and the Keychain after every update, because it took each version for a new app. It asks one last time after the update to this version.
- "Run now" no longer reports an error for longer scheduled jobs. Until now it said after half a minute that the job could not be started, although it ran fine.
- An interrupted VPS install can be started again. Until now the second try stopped at what the first had left on the server, and on a fast connection the server's firewall could stop the install too.
- Entering an API key works again. Until now the first setup said it could not reach the provider, even for a good key.
- Adding a VPS no longer leaves skills behind. When a skill had built its own Python environment, it used up the bot's size limit, and other skills were left out or the set-up stopped. That environment now stays on its own machine.
- Rebuild restores the connection to the VPS even when the Mac has lost its pairing key. Nisso now asks for Keychain access at the start of adding a VPS, not at the end after a long copy.
- A bot on the VPS uses the VPS's own browser. Until now it was given the address of the Mac's browser, which the VPS cannot reach, so the bot could not open web pages.
- Bots that work with a Claude subscription answer on the VPS too. The part that connects Claude to the bots was missing from the server, so they did not work there even after signing in.
- Answers from bots on the VPS appear at once. The server did not pass the answer, the bot's questions and inbox changes on to the open page or phone, so the bot seemed not to answer.
- Bots with many skills reach the VPS too. Nisso sends them in smaller parts and goes on where it stopped after a break. Until now everything went at once: on a slower upload it timed out and started over, and later changes did not get across either.
- No more conflicts reported for bots you did not change. After the memory was turned on, Nisso's own settings differed between the machines, so it said every bot was changed on both.
- A bot's question reaches "Needs you" even if you close the conversation right after sending your message. Until now Nisso lost sight of the work in that case.
- One faulty scheduled job no longer stops the sync of your two machines. Taking over a job with an allowed delay failed, and from then on no change to the bots reached the other machine.
- The VPS addresses you by your name and in your language. Both settings are now the same on the two machines; before, the bots on the VPS could write in English and use the wrong name.
- Nisso no longer crashes when it closes a bot's web page. It happened when the page opened a pop-up message and the bot had already moved on. Messages from the bots' pages no longer pop up in front of you: the bot answers them, or they close after 20 seconds.

## [0.1.5] - 2026-12-21

### Improvements

- Shared guests' bots can read web pages too when the share has web turned on. They can open only public pages, up to 200 a day, and never use your paid keys.

### Bug fixes

- Bots can read web pages without a key. Until now every page read failed when no web key was set; now Nisso downloads the page from your own machine and asks a free service only when that yields too little text.
- Bots ask clear questions on the Needs you cards. If the engine does not answer for a moment, a bot's question still arrives properly, not as raw text that starts with an error message. A question is at most two sentences, with the reason and the file holding the details behind it, which opens from the card. If a bot still stops with a long text, the card shows the gist and folds the rest away. Cards name a task by its title, not by task ids or tool names.

## [0.1.4] - 2026-12-20

### New features

- You can edit the documents on your Mac from the phone. Make new documents and folders, rename, move, favourite and delete them (a deleted file goes to the Mac's Trash), and share a document as a PDF. The bar above the keyboard has formatting, photos and dictation; in a table it adds and deletes rows and columns, and a block's menu moves, duplicates and deletes it. If the connection breaks meanwhile, the phone keeps the text and saves it as soon as it reaches the Mac again. If a bot edits the same file meanwhile, you decide which version stays, and both are kept in the History.

### Improvements

- Scheduled jobs run on the machine where you made them. Each job shows its machine (Mac or VPS) and can be moved to the other from its menu. If the machine a job lives on is off, the other one does not take over: the missed run goes to Needs you, where you can run it here once or move the job here. When the VPS is back, it waits a few minutes before it runs what it missed, so a job you ran or moved in the meantime does not run twice. The machine switcher only picks which machine you look at and moves nothing. If you have a VPS, update it right after the Mac (Settings › Home › Update the VPS). Until then, jobs keep running where they ran; a job made on the Mac in the meantime runs on the Mac, one made on the VPS may wait until the VPS is updated, and jobs cannot be moved.
- Telegram and the other messaging channels are gone. After the update the app tells you once, and deletes the stored bot tokens; your own keys (an MCP server's, for example) stay. To be sure, also revoke the old bot tokens with the provider. You reach your bots in the phone app.

### Bug fixes

- Conversations and scheduled jobs work on the VPS again. Until now a conversation there did not start, and the two machines' settings were not kept the same. Updating the VPS now also removes the old files it no longer uses.

## [0.1.3] - 2026-12-18

### New features

- Nisso and the starter team have faces of their own. Nisso has a new picture, and Dev, Writer and Researcher get their own character instead of an initial when you create them.
- In a new conversation you can pick which bot you talk to, right below the message. Bots shared with you are there too, and what you have typed stays. Choose the default one in Settings › General.
- Nisso is at the side of your screen, whichever app you work in. Write to your bots from the narrow tab, see which one needs you, and answer right there. Drag it anywhere; in Settings › Appearance you choose how clear its glass is, or turn it off.
- Bots can ask each other when they get stuck on a task. The question goes first to the bot that gave the task, and to you only if that bot cannot decide or does not answer in 15 minutes. Turn it on in Settings › General.
- Published apps can show fresh data. The refresh button of a dashboard now works in place when the bot gives its own service with it. Apps published earlier have to be published once more by the bot.
- You can speak instead of typing. Conversations, documents, the window at the side of the screen and the bots' questions have a microphone button: what you say goes to the cursor as text, and is sent only when you send it. It works from the phone too. It needs a download of about 670 MB, once, under Settings › General › Dictation. Your voice does not go to another company's server: it becomes text on your own machine. A VPS needs at least 2 GB of free memory for it.
- Every task that a bot works on in a conversation gets a kanban card by itself. The card is in Running during the work, then goes to Done, or says that it was stopped or interrupted. From a conversation of a project it goes to the project's own board, and the Information panel of the conversation shows it too. A mere question or a short answer gets no card.
- The kanban can be turned on and off in Settings, under General. When off, Tasks disappears from the menu, the projects, the search and the phone, and bots add no new tasks. The existing tasks stay.
- Reach Nisso from your phone without Tailscale on it. Turn it on in Settings › Phone and scan the QR code; nothing has to be installed on the phone. The Mac still needs Tailscale: it gives the Mac a public address, where only a phone that you paired can get in. The Mac has to be awake. Phones that are already paired go on working as before.
- You can set on your phone when it tells you that something needs you: only when you are not at the computer, always or never. Each phone has its own setting, under Settings › This phone. On a VPS there are two: always or never.

### Improvements

- Questions for you wait. Nisso used to close them without an answer after three days; now they stay until you answer or close them.
- You can ask back on a question in Needs you. The card says why the bot asks; decide with one button, or talk it over right there, in the conversation the question came from.
- Bots in the sidebar start at the left edge. The arrow that opens their conversations is now on the right.
- A document in a new tab can be edited, beside the other tabs, like a conversation. It used to open in a new column and could only be read.
- You can attach files of up to 2 GB to a message, on the Mac and from the phone. On the phone you see how far the upload is, you can write the message meanwhile, and if the connection breaks it goes on from where it was. Keep Nisso open on it until it is done. A bot that somebody shared with you still takes files of up to 25 MB.
- A conversation's project stands in its header, next to the bot's name, and opens the project or moves the conversation from there. Without a project a small folder icon shows where to put it in one. On the phone the message field is more compact and all its buttons are in one row: the bot's name, the project's folder (with a blue dot when one is picked), the plus, the microphone and send. On the phone the rows and cards of Needs you open with one tap, without a separate Review button.
- The phone page loads faster. The Mac sends its files compressed and the phone keeps them, so it downloads about a fifth of what it did.

### Bug fixes

- A bot hears when a task it handed out is finished. The report comes to the conversation the task was started from, even if you closed or restarted Nisso meanwhile.
- A restart, an update or a sleeping Mac no longer ruins running tasks. A task that was cut off starts again by itself and it does not count as a failure; after sleep the bot goes on where it was.
- Tasks no longer get stuck on the board. A shortened bot name finds the right bot; if there is no such bot, the task stops and says why. Moving the Mac to another network does not hold a task up either.
- An update goes through even while a bot is working. A process left behind in the background could keep Nisso's engine from starting.
- The side panel of a conversation shows the tasks that were started from it. With a separate copy of Nisso's engine on your computer, bots made their tasks with that one, so a task did not know its conversation and its report never arrived.
- To-do lists in documents stay lists. A pasted link or an empty item used to turn the whole list into raw text the next time you opened it.
- The engine updates with a lot of data too. The backup before an update was cut off after a minute, and the app went on with the old engine without a word. Moving a larger Nisso to a VPS is fixed the same way.
- The tasks of a new project appear at once. The app used to notice changes on a project's newly made board only within five minutes.
- Attach a file that is too large and Nisso says so at once, with the size it takes. On the phone it used to send the file first and then show only an error code.
- A message is no longer lost when the connection breaks while it is sent. If it did not go out, its text comes back to the message box; if it did, the conversation shows it.
- A phone you unpair is out at once. Its requests under way end too, not only its new connections.
- Pairing a phone tells you when Tailscale does not run on the Mac or its HTTPS is off. It used to give a QR code that the phone could not get in with; now it says what is missing.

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
[0.1.6]: https://github.com/nissohq/nisso-releases/releases/tag/v0.1.6
[0.1.5]: https://github.com/nissohq/nisso-releases/releases/tag/v0.1.5
[0.1.4]: https://github.com/nissohq/nisso-releases/releases/tag/v0.1.4
[0.1.3]: https://github.com/nissohq/nisso-releases/releases/tag/v0.1.3
[0.1.2]: https://github.com/nissohq/nisso-releases/releases/tag/v0.1.2
[0.1.1]: https://github.com/nissohq/nisso-releases/releases/tag/v0.1.1
[0.1.0]: https://github.com/nissohq/nisso-releases/releases/tag/v0.1.0
