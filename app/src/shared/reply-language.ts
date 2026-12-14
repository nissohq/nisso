import type { Lang } from './i18n'

/** English name of a language code ("hu" -> "Hungarian"); the code itself when unknown. */
export function englishLanguageName(lang: Lang): string {
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' }).of(lang) ?? lang
  } catch {
    return lang
  }
}

/** Last line of every bot-facing prompt that starts a conversation or relays a message to a bot. */
export function replyLanguageLine(owner: string, lang: Lang): string {
  return `Respond to ${owner} in ${englishLanguageName(lang)}.`
}
