# Contributing

Thank you for helping. Bug reports, fixes, translations and clear questions are all welcome. For a bigger change, please
open an issue first, so that you do not work on something that will not be merged.

Report security problems as described in [SECURITY.md](SECURITY.md), not in an issue.

## Set up

You need macOS on Apple Silicon, the Xcode command line tools, Node.js 22 and pnpm 10. The Python tests also need
[uv](https://docs.astral.sh/uv/).

```sh
git clone https://github.com/nissohq/nisso.git
cd nisso/app
pnpm install
```

Run the app against a mock engine, with made-up data and no model key:

```sh
pnpm mock                                          # in one terminal
NISSO_BASE_URL=http://127.0.0.1:9799 pnpm dev      # in another
```

The app opens with its first-run set-up. `pnpm dev` alone starts the app with its real engine, which it downloads on the first run. Either way the development
build keeps its data in `~/Library/Application Support/nisso-dev`, apart from an installed Nisso.

## Before you open a pull request

```sh
pnpm test        # all tests of the app
pnpm typecheck
pnpm test:py     # only if you changed app/engine
```

- Add or change a test with every change in behaviour.
- Every text a user sees goes into the locale files, in Hungarian and English. If you do not speak one of them, say so in
  the pull request. See [docs/translating.md](docs/translating.md).
- Keep a pull request to one subject, and write code comments and commit messages in English.
- A new dependency must have a licence that allows it; `scripts/engine/notices.mjs` checks this at every build.
- Use invented names, addresses and keys in tests and screenshots.

[docs/architecture.md](docs/architecture.md) explains how the code is put together. To retake the pictures in the README,
see `app/scripts/screenshots/take.mjs`.

## Licence

By contributing you agree that your work is licensed under the [Apache License 2.0](LICENSE), as section 5 of the licence
says. Only send code you have the right to share.
