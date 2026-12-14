import { formatDate, formatTime, type RelativeT } from '../../shared/i18n/format'
import { liveLang, translateLive } from '../../shared/i18n/errors'
import type { Lang } from '../../shared/i18n'

/**
 * When a message arrived, the way a mail list shows it: "just now", "5 min ago", "2:32 PM" (earlier today), "yesterday",
 * "dec. 7." (this year), "2025. dec. 31." (English: "just now", "5 min ago", "2:32 PM", "yesterday", "Dec 7", "Dec 31, 2025").
 * `ts` is unix seconds, `nowMs` epoch millis, local wall clock; language and translator default to the live UI ones.
 */
export function messageTime(ts: number, nowMs: number = Date.now(), lang: Lang = liveLang(), t: RelativeT = translateLive): string {
  const sec = nowMs / 1000 - ts
  if (sec < 60) return t('common.time.now')
  if (sec < 3600) return t('common.time.minutes', { count: Math.floor(sec / 60) })
  const d = new Date(ts * 1000)
  const now = new Date(nowMs)
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  if (day(d) === day(now)) return formatTime(d, lang, 'numeric')
  if (day(d) === day(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1))) return t('common.time.yesterday')
  return formatDate(d, lang, d.getFullYear() === now.getFullYear() ? 'shortMonth' : 'shortYear')
}

/** The full local date and time, for a tooltip. */
export function fullTime(ts: number, lang: Lang = liveLang()): string {
  const d = new Date(ts * 1000)
  return `${formatDate(d, lang, 'long')} ${formatTime(d, lang)}`
}
