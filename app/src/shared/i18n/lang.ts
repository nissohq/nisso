/// <reference types="vite/client" />
/** Pure language helpers (no i18next): safe to import from the main process. */

/** A language code: the name of a `src/locales/<code>/` folder. */
export type Lang = string
/** `'auto'` (follow the OS) or a supported language code. */
export type LanguageSetting = string

/** `src/locales/<code>/meta.json`: the language's own name and its Intl (BCP 47) tag. */
export interface LangMeta {
  name: string
  intl: string
}

/** Pure: language metadata by code from a `locales/<code>/meta.json` glob map (tested with fake maps). */
export function languagesFromGlob(modules: Record<string, { default: LangMeta }>): Record<Lang, LangMeta> {
  const out: Record<Lang, LangMeta> = {}
  for (const [path, mod] of Object.entries(modules)) {
    const code = path.split('/').slice(-2, -1)[0]
    if (code) out[code] = mod.default
  }
  return out
}

export const LANGUAGE_META: Record<Lang, LangMeta> = languagesFromGlob(
  import.meta.glob<{ default: LangMeta }>('../../locales/*/meta.json', { eager: true })
)
/** Every language that has a locale folder, sorted by code. */
export const SUPPORTED_LANGS: readonly Lang[] = Object.keys(LANGUAGE_META).sort()

export const isSupportedLang = (v: unknown, langs: readonly Lang[] = SUPPORTED_LANGS): v is Lang =>
  typeof v === 'string' && langs.includes(v)

/** A valid stored/requested setting: `'auto'` or a supported code. */
export const isLanguageSetting = (v: unknown, langs: readonly Lang[] = SUPPORTED_LANGS): v is LanguageSetting =>
  v === 'auto' || isSupportedLang(v, langs)

/** `auto`: the first supported code the OS locale starts with, else English. */
export function resolveLanguage(setting: LanguageSetting, osLocale: string, langs: readonly Lang[] = SUPPORTED_LANGS): Lang {
  if (setting !== 'auto') return setting
  const os = osLocale.toLowerCase()
  return langs.find((l) => os === l || os.startsWith(l + '-') || os.startsWith(l + '_')) ?? 'en'
}

/** The Intl tag of a language (the code itself when unknown). */
export const intlTag = (lang: Lang): string => LANGUAGE_META[lang]?.intl ?? lang
