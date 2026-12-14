import { replyLanguageLine } from '../shared/reply-language'
import { tMain } from './i18n'
import { currentLanguage, currentOwnerName } from './prefs'

export { englishLanguageName, replyLanguageLine } from '../shared/reply-language'

/** A trailing reply-language line (any owner name, any language), as `withReplyLanguage` appends it. */
const TRAILING_REPLY_LINE = /\n\nRespond to [^\n]+ in [^\n.]+\.\s*$/

/** `text` without a trailing reply-language line; for display only, the stored comment keeps it. */
export const stripReplyLanguage = (text: string): string => text.replace(TRAILING_REPLY_LINE, '')

/** The reply-language line for the owner and language currently set in the prefs. */
export const currentReplyLanguageLine = (): string => replyLanguageLine(currentOwnerName(), currentLanguage())

/** `text`, a blank line, then the current reply-language line. */
export const withReplyLanguage = (text: string): string => `${text}\n\n${currentReplyLanguageLine()}`

/**
 * App page names as the owner sees them in the UI (so a bot names the page the owner knows).
 * They follow the UI language; the prompt text around them is English.
 */
export const uiNames = {
  needsYou: (): string => tMain('home.brief.todoTitle'),
  publishedApps: (): string => tMain('apps.title'),
  documents: (): string => tMain('docs.page.title'),
  history: (): string => tMain('docs.panel.history'),
  browser: (): string => tMain('chat.info.browser')
}
