# Architecture

Nisso is an Electron app (TypeScript, React 19) under `app/`.

The bots themselves run in an engine: [Hermes Agent](https://github.com/NousResearch/hermes-agent) by Nous Research, a
Python program that Nisso downloads as a ready-made pack, starts and updates. Nisso adds the desktop app, the phone view,
the server set-up and three engine plugins (`app/engine/plugins/`).

## Processes

- **Main** (`app/src/main/`): the services. It talks to the engine over HTTP and a WebSocket on loopback
  (`engine-api/`, `chat/`), keeps app state in `userData` (`prefs.json`, `state.json`, ...), and runs the published-apps server, the
  app's own MCP server (inbox, published apps, documents, browser takeover, server set-up), the bots' browsers and their
  CDP relay, the phone bridge and the updates. Only `engine/` knows where the engine lives.
- **Core** (`app/src/core/`): parts without Electron that the Mac app and the server share (VPS set-up, SSH, pairing,
  moving and syncing the bots between machines).
- **Server** (`app/src/server/`): the same services without a window, for a VPS (`pnpm build:server`).
- **Preload** (`app/src/preload/`): exposes one typed API (`window.nisso`, see `app/src/shared/ipc.ts`) and nothing else.
- **Renderer** (`app/src/renderer/`): the React UI. It never touches Node or the file system directly.

## The engine

The packaged app always runs its own engine. `app/engine.lock.json` pins every pack by address, size and SHA-256, and
each pack carries an Ed25519 signature that the app checks before it unpacks it (`main/engine/`). Packs are built with
`app/scripts/engine/` and `app/scripts/server/`. The mode `external` exists only for development against the mock server.

The UI never names the engine (`app/src/locales/no-engine-name.test.ts`); the licence texts do.

## Shared code

`app/src/shared/` is imported by both sides and has no Node imports: IPC types and channel names, the phone bridge's
`REMOTE_POLICY` (every IPC method is `remote`, `client` or `denied` for the phone), the identity
(`identity.json`: name, appId, URL schemes) and pure helpers.

## The phone view

The phone bridge (`main/mobile/`) serves its own small React app (`renderer/mobile/`) that uses the same components.
Requests go over a WebSocket and pass `REMOTE_POLICY`; what must stay on the Mac is `denied` there.

On a Mac the bridge listens on loopback and Tailscale publishes it to the owner's own devices. On a VPS it is reached
either over Tailscale or over public HTTPS (Caddy with a Let's Encrypt certificate); every device is paired first.

## Two machines

With a VPS, the Mac and the server share the bots and their settings (`core/sync/`), and the bots and scheduled jobs run
on one machine at a time. A bot on the server can use Nisso's browser on the Mac through an SSH
  tunnel the owner allows; the key opens no shell (`core/hands/`).

## Sharing a bot

A lent bot runs with its own profile inside a macOS Seatbelt sandbox (`app/engine/plugins/nisso_jail/`,
`main/sharing/`). The guest's Nisso reaches it over Tailscale only.

## Memory backends

With the built-in engine the user picks one memory backend (`prefs.engine.memory`, onboarding and Settings > Engine):

- **Nisso memory** (`nisso`, the default): the `nisso_memory` memory provider plugin of the engine, shipped in the core pack
  (`app/engine/plugins/nisso_memory/`, Python, no engine import outside `provider.py`/`extract.py`). One SQLite file per
  profile at `<engine home>[/profiles/<p>]/nisso_memory/memory.db` (FTS5, optional vectors). Embeddings: none, the
  OpenAI/OpenRouter API, or the `memory-local` pack (e5-small int8, ONNX). The app reads the file read-only through
  `node:sqlite` (`main/memory/nisso-view.ts`) and writes through the plugin's CLI on the core Python
  (`python -I <plugin>/__main__.py save …`, `main/memory/sink.ts`), so every write passes the same guards.
- **Hindsight** (`hindsight`): the memory pack (Hindsight server + pg0 postgres), downloaded only when chosen.
- **None** (`none`): no provider; the app saves nothing.

`main/memory/view.ts` routes the memory view to the active backend. On the VPS the Hindsight unit exists only in
Hindsight mode (`core/vps/units.ts`). A move carries Nisso memory as per-profile `VACUUM INTO` snapshots
(`nisso-memory/<profile>.db`) and Hindsight's database only in Hindsight mode (`core/move/local-side.ts`).

## Import

`main/importer/` brings agents over from a Hermes or OpenClaw install on the same Mac. A Python helper
(`app/engine/importer/`, run with the core pack's Python) reads the old install into a work folder in `userData`; the main
process writes from there through the engine's API and `main/memory/`. A journal lets a run go on after a restart. The old
install is never written. `vendor/` is the OpenClaw script of Nous Research, unmodified (see NOTICE).

## Releases

A maintainer makes each release on a Mac; CI only tests (`.github/workflows/ci.yml`).

1. Raise `version` in `app/package.json` and commit.
2. Write `notes.json`: `{ "hu": ["..."], "en": ["..."] }`, one plain sentence for each change a user can see.
3. `cd app && ENGINE_SIGNING_KEY=<key file> pnpm release:publish --notes notes.json --dry-run`, then the same without
   `--dry-run` (OpenSSL 3 must be first in `PATH`). It builds the app, signs it ad hoc (`scripts/adhoc-sign.cjs`), makes
   the DMG and the update feed `latest-nisso.json`, signs the feed with the engine packs' release key, and creates the
   GitHub release in the repository named in `src/shared/identity.json`.

There is no Apple certificate yet, so a first-time user has to allow the app by hand (see the README).
`electron-builder.config.cjs` also has a signed and a notarized mode for the day there is one.

The installed app reads the feed from GitHub Releases and replaces itself (`main/updates/`): it refuses a feed without
the release key's signature, and checks the size and SHA-256 of the DMG and the signature seal of the app inside. A published version is never replaced; a bad release is
fixed by the next one.

This source tree is exported from the maintainers' working repository with `app/scripts/release/export-public.mjs`.

## Tests

`cd app && pnpm test && pnpm typecheck`. Vitest runs main-side tests in Node and renderer tests in jsdom. Guard tests
keep identity values, engine paths and user-facing strings in their one place. `pnpm test:py` runs the tests of the
Python plugins, and `scripts/sharing/engine-tests.sh` runs them inside the pinned engine, which it downloads.

`pnpm mock` starts an engine with invented data for development (see `CONTRIBUTING.md`).
