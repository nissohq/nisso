import type { TOptions, i18n } from 'i18next'
import { createI18n, type Lang } from '../shared/i18n'
import { currentLanguage, setCurrentPrefs, type Prefs } from './prefs'

const cache = new Map<Lang, i18n>()

/** Main-process translation in the language currently set in the prefs (full dotted keys, string literals). */
export function tMain(key: string, options: TOptions = {}): string {
  const lang = currentLanguage()
  let inst = cache.get(lang)
  if (!inst) {
    inst = createI18n(lang, { react: false })
    cache.set(lang, inst)
  }
  return inst.t(key, options) as string
}

const languageListeners = new Set<() => void>()

/** Native texts built once (application menu) or cached (tray) rebuild themselves when the language changes. */
export function onLanguageChanged(fn: () => void): () => void {
  languageListeners.add(fn)
  return () => void languageListeners.delete(fn)
}

export function languageChanged(): void {
  for (const fn of languageListeners) fn()
}

/** Installs the loaded prefs as the language source. Native texts built before this (the application menu is
 * installed before the services start) used the OS language, so they rebuild once now. */
export function installPrefs(prefs: Prefs): void {
  setCurrentPrefs(prefs)
  languageChanged()
}
