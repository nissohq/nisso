# Translating Nisso

The app ships in Hungarian (`hu`, the source language) and English (`en`, the fallback). This guide explains how to fix a translation, how to add a language, and the rules the tests enforce. All paths are relative to `app/`.

## Where the text lives

All user-visible text is in `src/locales/<lang>/<area>.json`, one file per area (`inbox.json`, `settings.json`, ...). Every file has the shape `{ "<area>": { ... } }`. At startup all files of a language are deep-merged into one resource, so there is a single i18next namespace.

Code never contains UI copy. It calls `t('inbox.actions.approve')` with the full dotted key.

## Fixing or improving a translation

Edit the value in `src/locales/<lang>/<area>.json`. Do not rename keys. Run `pnpm test` (see below).

## Adding a language

The language list is discovered from the `src/locales/` folders, so no code changes are needed.

1. Copy `src/locales/en` to `src/locales/<code>` (for example `de`).
2. Edit `src/locales/<code>/meta.json`: `name` is the language's own name (shown in the language select, for example `"Deutsch"`) and `intl` is its BCP 47 tag used for dates and numbers (for example `"de-DE"`).
3. Translate every value in the other JSON files. Keep the keys, the `{{placeholders}}` and the plural suffixes (see below) unchanged.
4. Run `pnpm test`. The locale tests fail until every language has the same files and the same keys, no value is empty, and `meta.json` has both fields.

With the `auto` setting the app picks the first language whose code the OS locale starts with, and falls back to English. Saved settings with an unknown code are rejected.

Plural forms follow CLDR (`Intl.PluralRules` through i18next). English needs `_one` and `_other`; other languages may need more (`_few`, `_many`, ...). See the i18next plural docs for your language.

## Key naming

- Keys are dotted English meaning-keys, `<area>.<group>.<name>`: `inbox.actions.approve`, `settings.language.label`. Name the meaning, not the wording.
- Keys are always string literals at the call site: `t('inbox.actions.approve')`. Never build a key from a variable. For a dynamic choice, write an explicit map such as `Record<Union, string>` whose values are literal keys, then call `t(MAP[value])`.
- Use interpolation for variable parts: `"greeting": "Hello {{name}}"`. Never concatenate translated pieces in code.
- Never write the app's own name: use `{{product}}` (and `{{productInitial}}` for its first letter). It is filled in
  from the app identity for every key. Do not name the engine in the UI: write "engine"
  (`src/locales/no-engine-name.test.ts` checks this).
- Errors raised in the main process are coded (`errors.<area>.<name>`) and translated where they are displayed.
- Identifiers, tool names and JSON keys stay English. Only UI copy is translated.

## Plurals

Use i18next plural suffixes and pass `count`:

```json
"countLabel_one": "{{count}} item",
"countLabel_other": "{{count}} items"
```

```ts
t('apps.countLabel', { count: n })
```

The code uses the base key (`apps.countLabel`); the `_one` / `_other` variants must both exist in the locale file.

## Dates, times and numbers

Do not hand-format them. Use the helpers in `src/shared/i18n/format.ts` (`formatDate`, `formatTime`, `groupedNumber`, ...), which follow the active language.

## What the tests enforce

- `src/locales/locales.test.ts`: every language has the same files and key sets (`meta.json` is excluded: it is metadata, but it must have `name` and `intl`), no value is empty, every key used in the source exists in `hu`, and every `hu` key is used somewhere.
- `src/i18n-guard.test.ts`: no Hungarian string literal, template literal or JSX text (anything containing a Hungarian accented letter: á é í ó ö ő ú ü ű) may appear in `src/renderer`, `src/shared` or `src/main` outside the locale files. Comments are ignored, and so are test files.
  - If a Hungarian string must stay (a value parsed from CLI output, a regex that matches Hungarian text), put `// i18n-ignore: <reason>` on the same line. Use it sparingly.
  - Files that still contain Hungarian for a known reason are listed in `PENDING` in that test, each with a reason. The test also fails when a `PENDING` entry no longer contains Hungarian, so remove entries as the files get cleaned up.
- Tests run in Hungarian (`src/renderer/test-setup.ts` initialises `hu`). To test another language, create an i18n instance for it, as the `i18n.en.test.tsx` files do.
