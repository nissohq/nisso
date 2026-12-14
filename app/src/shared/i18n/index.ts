/// <reference types="vite/client" />
import i18next, { type i18n } from 'i18next'
import { initReactI18next } from 'react-i18next'

import { IDENTITY, LEGACY_IDENTITY } from '../identity'
import type { Lang } from './lang'
export * from './lang'

type Tree = { [k: string]: Tree | string }

function isTree(v: unknown): v is Tree {
  return typeof v === 'object' && v !== null
}

function deepMerge(into: Tree, from: Tree): Tree {
  for (const [k, v] of Object.entries(from)) {
    const cur = into[k]
    if (isTree(v) && isTree(cur)) deepMerge(cur, v)
    else into[k] = isTree(v) ? deepMerge({}, v) : v
  }
  return into
}

const modules = import.meta.glob<{ default: Tree }>('../../locales/*/*.json', { eager: true })

/** One resource per language: all `locales/<lang>/<area>.json` files deep-merged. */
function buildResources(): Record<Lang, { translation: Tree }> {
  const out: Record<Lang, { translation: Tree }> = {}
  for (const [path, mod] of Object.entries(modules)) {
    if (path.endsWith('/meta.json')) continue // language metadata, not a translation area
    const lang = path.split('/').slice(-2, -1)[0] as Lang
    deepMerge((out[lang] ??= { translation: {} }).translation, mod.default)
  }
  return out
}

/** A fresh, synchronously (pass `{ react: false }` for main-process use: no global react-i18next binding) initialised instance bound to react-i18next. */
export function createI18n(lang: Lang, opts: { react?: boolean } = {}): i18n {
  const instance = i18next.createInstance()
  if (opts.react !== false) instance.use(initReactI18next)
  void instance.init({
    lng: lang,
    fallbackLng: ['en', 'hu'],
    resources: buildResources(),
    returnNull: false,
    initAsync: false,
    // The app's own name comes from the identity (`{{product}}`), never from the copy: the public build is renamed.
    interpolation: {
      escapeValue: false,
      defaultVariables: { product: IDENTITY.productName, productInitial: IDENTITY.productName.charAt(0), legacyProduct: LEGACY_IDENTITY.productName }
    },
    parseMissingKeyHandler: () => ''
  })
  return instance
}
