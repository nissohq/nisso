import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

const LOCALES = join(__dirname)
const SRC = join(__dirname, '..')
const langs = readdirSync(LOCALES).filter((n) => statSync(join(LOCALES, n)).isDirectory())

type Json = { [k: string]: Json | string }

function files(lang: string): string[] {
  return readdirSync(join(LOCALES, lang))
    .filter((f) => f.endsWith('.json') && f !== 'meta.json') // meta.json is language metadata, not a translation area
    .sort()
}

function flatten(obj: Json, prefix = '', out: Record<string, string> = {}): Record<string, string> {
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k
    if (typeof v === 'string') out[key] = v
    else flatten(v, key, out)
  }
  return out
}

function load(lang: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const f of files(lang)) {
    const flat = flatten(JSON.parse(readFileSync(join(LOCALES, lang, f), 'utf8')) as Json)
    for (const key of Object.keys(flat)) {
      expect(out[key], `duplicate key ${key} in ${lang}/${f}`).toBeUndefined()
    }
    Object.assign(out, flat)
  }
  return out
}

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) {
      if (name === 'node_modules' || name === 'locales') continue
      walk(p, out)
    } else if (/\.(ts|tsx)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name) && name !== 'test-setup.ts') {
      out.push(p)
    }
  }
  return out
}

const sources = walk(SRC).map((p) => ({ path: relative(SRC, p), text: readFileSync(p, 'utf8') }))

const KEY = String.raw`((?:[a-z][A-Za-z0-9_-]*:)?[A-Za-z][\w.-]*)`
/** Every call form that takes a translation key literal: t('key') (also i18n.t), the plain-helper translators
 * (tr / tf are local names for a passed t), tMain('key') in main and translateLive('key'). */
const CALL = new RegExp(String.raw`\b(?:t|tr|tf|tMain|translateLive)\(\s*(['"])` + KEY + String.raw`\1`, 'g')
/** Key-carrying props and fields: i18nKey="key", and { labelKey: 'key' } style table entries. */
const FIELD = new RegExp(String.raw`(?:\bi18nKey=|\b(?:labelKey|titleKey|descKey|promptKey|introKey|subKey|badgeKey|textKey|hintKey|bodyKey)\s*:\s*)(['"])` + KEY + String.raw`\1`, 'g')
/** Values of `const SOMETHING_KEY(S) = { a: 'area.key', ... }` maps (the Record<Union, key> pattern). */
const KEY_MAP = /\bconst\s+[A-Z][A-Z0-9_]*_KEYS?\b[^=]*=\s*\{([\s\S]*?)\n?\}/g
const MAP_VALUE = /:\s*(['"])([a-z][A-Za-z0-9]*(?:\.[\w-]+)+)\1/g

function usedKeys(): { key: string; file: string }[] {
  const found: { key: string; file: string }[] = []
  for (const s of sources) {
    for (const re of [CALL, FIELD]) {
      for (const m of s.text.matchAll(re)) found.push({ key: m[2].replace(/^[A-Za-z0-9_-]+:/, ''), file: s.path })
    }
    for (const map of s.text.matchAll(KEY_MAP)) {
      for (const m of map[1].matchAll(MAP_VALUE)) found.push({ key: m[2], file: s.path })
    }
  }
  return found
}

describe('locale files', () => {
  it('has hu and en', () => {
    expect(langs).toEqual(expect.arrayContaining(['en', 'hu']))
  })

  it('every language has a meta.json with a name and an intl tag', () => {
    for (const lang of langs) {
      const meta = JSON.parse(readFileSync(join(LOCALES, lang, 'meta.json'), 'utf8')) as Record<string, unknown>
      expect(typeof meta.name === 'string' && meta.name.trim() !== '', `${lang} name`).toBe(true)
      expect(typeof meta.intl === 'string' && meta.intl.trim() !== '', `${lang} intl`).toBe(true)
      expect(() => new Intl.Locale(meta.intl as string), `${lang} intl tag`).not.toThrow()
    }
  })

  it('every language has the same files and identical key sets', () => {
    const [ref, ...rest] = langs.sort().reverse() // hu first
    for (const lang of rest) {
      expect(files(lang), `files of ${lang}`).toEqual(files(ref))
      expect(Object.keys(load(lang)).sort(), `keys of ${lang}`).toEqual(Object.keys(load(ref)).sort())
    }
  })

  it('has no empty values', () => {
    for (const lang of langs) {
      for (const [key, value] of Object.entries(load(lang))) {
        expect(value.trim(), `${lang}:${key}`).not.toBe('')
      }
    }
  })

  it('split-sentence heads (*Before) keep the trailing space of hu', () => {
    // These end right before an element (<b>), so the space next to it has to live inside the string.
    const hu = load('hu')
    for (const lang of langs.filter((l) => l !== 'hu')) {
      const other = load(lang)
      for (const key of Object.keys(hu).filter((k) => k.endsWith('Before'))) {
        expect(/\s$/.test(other[key] ?? ''), `${lang}:${key} trailing space`).toBe(/\s$/.test(hu[key]))
      }
    }
  })

  it('only hu uses Hungarian quote marks', () => {
    for (const lang of langs.filter((l) => l !== 'hu')) {
      const bad = Object.entries(load(lang)).filter(([, v]) => v.includes('\u201e')).map(([k]) => k)
      expect(bad, lang).toEqual([])
    }
  })

  it('the usage scan sees every key-carrying form', () => {
    const scan = (text: string) => {
      const keys: string[] = []
      for (const re of [CALL, FIELD]) for (const m of text.matchAll(re)) keys.push(m[2])
      for (const map of text.matchAll(KEY_MAP)) for (const m of map[1].matchAll(MAP_VALUE)) keys.push(m[2])
      return keys.sort()
    }
    const sample = [
      "t('a.t')", "i18n.t('a.i18n')", "tMain('a.main')", "translateLive('a.live')", "tr('a.tr')", "tf('a.tf')",
      '<Trans i18nKey="a.trans" />', "{ labelKey: 'a.label', titleKey: 'a.title', descKey: 'a.desc', promptKey: 'a.prompt' }",
      "const SEVERITY_KEY: Record<S, string> = {\n  low: 'a.low',\n  high: 'a.high'\n}", "storage.getItem('not.a.key')"
    ].join('\n')
    expect(scan(sample)).toEqual(['a.desc', 'a.high', 'a.i18n', 'a.label', 'a.live', 'a.low', 'a.main', 'a.prompt', 'a.t', 'a.title', 'a.tf', 'a.tr', 'a.trans'].sort())
  })

  it('every key used in source exists in hu', () => {
    const hu = load('hu')
    // A plural key (`name_one` / `name_other`) is used as `name`.
    const exists = (key: string) => key in hu || `${key}_other` in hu
    const missing = usedKeys()
      .filter((u) => !exists(u.key))
      .map((u) => `${u.key} (${u.file})`)
    expect(missing).toEqual([])
  })

  it('every hu key is used somewhere in source', () => {
    // One pass over the sources: every quoted literal that is a bare key-like token (zero-width lookahead, so adjacent literals never swallow each other).
    const literals = new Set<string>()
    const LITERAL = /(?=(['"`])([\w.-]+)\1)/g
    for (const s of sources) for (const m of s.text.matchAll(LITERAL)) literals.add(m[2])
    const unused = Object.keys(load('hu')).filter((key) => {
      // Error codes (`errors.<code>`) are translated dynamically by `errorMessage`: the code literal is the usage.
      const name = key.startsWith('errors.') ? key.slice('errors.'.length) : key
      // Plural forms (`name_one` / `name_other`) are used through the bare `name` plus a `count` option.
      const base = key.replace(/_(zero|one|two|few|many|other)$/, '')
      return !(literals.has(key) || literals.has(name) || literals.has(base))
    })
    expect(unused).toEqual([])
  }, 60_000)
})
