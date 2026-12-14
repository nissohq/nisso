import { useEffect, useMemo, type ReactNode } from 'react'
import { I18nextProvider, useTranslation } from 'react-i18next'
import { createI18n, isSupportedLang, type Lang } from '../../shared/i18n'
import { setErrorTranslator } from '../../shared/i18n/errors'

export function I18nProvider({ lang, children }: { lang: Lang; children: ReactNode }) {
  const instance = useMemo(() => {
    const inst = createI18n(lang)
    // Plain helpers (`errorText`, `adminErrorText`) translate coded errors with the live instance.
    setErrorTranslator((k, o) => inst.t(k, o) as string)
    return inst
  }, []) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (instance.language !== lang) void instance.changeLanguage(lang)
  }, [instance, lang])
  // Screen readers and hyphenation follow the page's language.
  useEffect(() => {
    const set = (l: string): void => void (document.documentElement.lang = l)
    set(instance.language)
    instance.on('languageChanged', set)
    return () => instance.off('languageChanged', set)
  }, [instance])
  // Settings > Language on the Mac (or another window) pushes the new resolved language.
  useEffect(() => {
    const sub = typeof window !== 'undefined' ? window.nisso?.onLanguage : undefined
    if (typeof sub !== 'function') return
    return sub((next) => {
      if (isSupportedLang(next)) void instance.changeLanguage(next)
    })
  }, [instance])
  return <I18nextProvider i18n={instance}>{children}</I18nextProvider>
}

export const useT = useTranslation
