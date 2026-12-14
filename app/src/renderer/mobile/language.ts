import { useEffect } from 'react'
import type { NissoApi } from '../../shared/ipc'
import { useT } from '../i18n/I18nProvider'
import { isSupportedLang, resolveLanguage, type Lang } from '../../shared/i18n'

/** The last UI language the phone learned from the Mac. */
export const LANG_KEY = 'nisso.mobile.lang'

export type PhoneLanguageClient = {
  onLink(cb: (s: 'up' | 'down') => void): () => void
  api: Pick<NissoApi, 'getAppPrefs' | 'onLanguage'>
}

function read(storage: Storage | null): string | null {
  try {
    return storage?.getItem(LANG_KEY) ?? null
  } catch {
    return null
  }
}

function store(storage: Storage | null, lang: Lang): void {
  try {
    storage?.setItem(LANG_KEY, lang)
  } catch {
    /* no storage */
  }
}

/** The language the phone starts in without waiting for the Mac: the one it stored last, else the browser's
 * language resolved to a supported one, else English. */
export function initialPhoneLanguage(storage: Storage | null, browserLang: string | undefined): Lang {
  const saved = read(storage)
  if (isSupportedLang(saved)) return saved
  return resolveLanguage('auto', browserLang ?? '')
}

/** Follows the Mac's language: asks for it on every link up (after pairing and after each reconnect, so a change made
 * while the phone was away is caught up) and keeps pushed changes. Each answer is stored and passed to `apply`. */
export function syncPhoneLanguage(client: PhoneLanguageClient, storage: Storage | null, apply: (lang: Lang) => void): () => void {
  const take = (lang: unknown): void => {
    if (!isSupportedLang(lang)) return
    store(storage, lang)
    apply(lang)
  }
  const offLink = client.onLink((s) => {
    if (s !== 'up') return
    client.api.getAppPrefs().then((p) => take(p?.languageResolved), () => {})
  })
  const offPush = typeof client.api.onLanguage === 'function' ? client.api.onLanguage(take) : () => {}
  return () => {
    offLink()
    offPush()
  }
}

/** Mounted inside the I18nProvider: switches its live instance whenever the Mac's language arrives. */
export function usePhoneLanguage(client: PhoneLanguageClient, storage: Storage | null): void {
  const { i18n } = useT()
  useEffect(() => syncPhoneLanguage(client, storage, (lang) => void i18n.changeLanguage(lang)), [client, storage, i18n])
}
