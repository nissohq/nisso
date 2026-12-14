import type { Lang } from './index'
import { intlTag } from './lang'


type DateStyle = 'numeric' | 'short' | 'shortWeekday' | 'long' | 'day' | 'monthDay' | 'shortMonth' | 'shortYear' | 'weekday'

const DATE_OPTS: Record<DateStyle, Intl.DateTimeFormatOptions> = {
  numeric: {},
  short: { year: 'numeric', month: '2-digit', day: '2-digit' },
  long: { year: 'numeric', month: 'long', day: 'numeric' },
  day: { month: 'long', day: 'numeric', weekday: 'long' },
  monthDay: { month: '2-digit', day: '2-digit' },
  shortMonth: { month: 'short', day: 'numeric' },
  shortYear: { year: 'numeric', month: 'short', day: 'numeric' },
  weekday: { weekday: 'long' },
  shortWeekday: { weekday: 'short' }
}

/** `day` is the weekday date without the year ("december 8., kedd" / "Tuesday, December 8"); `monthDay` a compact numeric month and day; `shortMonth` an abbreviated month name and day ("dec. 8." / "Dec 8"); `shortYear` the same with the year. */
export function formatDate(d: Date, lang: Lang, style: DateStyle): string {
  return new Intl.DateTimeFormat(intlTag(lang), DATE_OPTS[style]).format(d)
}

export function formatTime(d: Date, lang: Lang, hour: 'numeric' | '2-digit' = '2-digit'): string {
  return new Intl.DateTimeFormat(intlTag(lang), { hour, minute: '2-digit' }).format(d)
}

/** Month name alone ("december" / "December", short "dec." / "Dec"). */
export function formatMonth(d: Date, lang: Lang, style: 'long' | 'short' = 'long'): string {
  return new Intl.DateTimeFormat(intlTag(lang), { month: style }).format(d)
}

/** Clock time with seconds ("09:00:30" / "09:00:30 AM"). */
export function formatTimeSeconds(d: Date, lang: Lang): string {
  return new Intl.DateTimeFormat(intlTag(lang), { hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(d)
}

/** A translator for the `common.time.*` keys (i18next's `t`, loosely typed so react-i18next's fits). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type RelativeT = (...args: any[]) => any

/**
 * How long ago `d` was, in the app's compact style ("now", "3 minutes ago", "2 hours ago", "yesterday", "5 days ago"),
 * from the keyed strings `common.time.*` (so Hungarian keeps its short wording; `Intl.RelativeTimeFormat` would not).
 * Older than 30 days it is the plain date. A future `d` counts as now.
 */
export function formatRelative(d: Date, now: Date, lang: Lang, t: RelativeT): string {
  const sec = Math.max(0, (now.getTime() - d.getTime()) / 1000)
  if (sec < 45) return t('common.time.now')
  const min = Math.floor(sec / 60)
  if (min < 60) return t('common.time.minutes', { count: Math.max(1, min) })
  const hours = Math.floor(sec / 3600)
  if (hours < 24) return t('common.time.hours', { count: hours })
  const days = Math.floor(sec / 86400)
  if (days < 2) return t('common.time.yesterday')
  if (days < 30) return t('common.time.days', { count: days })
  return formatDate(d, lang, 'numeric')
}

export function formatNumber(n: number, lang: Lang, opts?: Intl.NumberFormatOptions): string {
  return new Intl.NumberFormat(intlTag(lang), opts).format(n)
}
