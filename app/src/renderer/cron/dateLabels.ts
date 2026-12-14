import type { TFunction } from 'i18next'
import type { Lang } from '../../shared/i18n'
import { formatDate, formatTime } from '../../shared/i18n/format'

/** Cron weekday numbers (0 = Sunday … 6): short names, single letters, "every <day>" and "on <day>" forms. Explicit maps keep the keys literal. */
export const WEEKDAY_SHORT_KEYS = ['cron.weekday.short.0', 'cron.weekday.short.1', 'cron.weekday.short.2', 'cron.weekday.short.3', 'cron.weekday.short.4', 'cron.weekday.short.5', 'cron.weekday.short.6'] as const
export const WEEKDAY_MINI_KEYS = ['cron.weekday.mini.0', 'cron.weekday.mini.1', 'cron.weekday.mini.2', 'cron.weekday.mini.3', 'cron.weekday.mini.4', 'cron.weekday.mini.5', 'cron.weekday.mini.6'] as const
export const WEEKDAY_EVERY_KEYS = ['cron.weekday.every.0', 'cron.weekday.every.1', 'cron.weekday.every.2', 'cron.weekday.every.3', 'cron.weekday.every.4', 'cron.weekday.every.5', 'cron.weekday.every.6'] as const
export const WEEKDAY_ON_KEYS = ['cron.weekday.on.0', 'cron.weekday.on.1', 'cron.weekday.on.2', 'cron.weekday.on.3', 'cron.weekday.on.4', 'cron.weekday.on.5', 'cron.weekday.on.6'] as const

/** Full weekday name for a cron weekday number (0 = Sunday), in the language's own casing. */
export const weekdayName = (day: number, lang: Lang): string => formatDate(new Date(2024, 0, 7 + day), lang, 'weekday')
/** Full weekday name of a timestamp. */
export const weekdayOf = (t: number, lang: Lang): string => formatDate(new Date(t), lang, 'weekday')
export const capitalize = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1)

export const startOfDay = (t: number): number => {
  const d = new Date(t)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}
export const addDays = (t: number, n: number): number => {
  const d = new Date(t)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n).getTime()
}
/** Two-digit clock time: "09:00" / "09:00 AM". */
export const hhmm = (t: number, lang: Lang): string => formatTime(new Date(t), lang, '2-digit')
/** "Dec 8" */
export const shortDate = (t: number, lang: Lang): string => formatDate(new Date(t), lang, 'shortMonth')
/** Clock time without a leading zero: "9:00" / "9:00 AM". */
export const clockOf = (t: number, lang: Lang): string => formatTime(new Date(t), lang, 'numeric')
/** Clock time from an hour and a minute. */
export const clockHM = (h: number, m: number, lang: Lang): string => formatTime(new Date(2000, 0, 1, h, m), lang, 'numeric')
/** "Wednesday, Nov 25" */
export const dayLabel = (t: number, tf: TFunction, lang: Lang): string => {
  const d = new Date(t)
  return tf('cron.date.dayLabel', { date: formatDate(d, lang, 'shortMonth'), weekday: weekdayOf(t, lang) })
}
/** "Tuesday, December 8" */
export const longDate = (t: number, lang: Lang): string => formatDate(new Date(t), lang, 'day')
/** "today 08:30", "yesterday 22:30", "Friday 09:00", otherwise "Nov 3" */
export function whenLabel(t: number, now: number, tf: TFunction, lang: Lang): string {
  const diff = Math.round((startOfDay(now) - startOfDay(t)) / 86_400_000)
  if (diff === 0) return tf('cron.when.today', { time: hhmm(t, lang) })
  if (diff === 1) return tf('cron.when.yesterday', { time: hhmm(t, lang) })
  if (diff > 1 && diff < 7) return tf('cron.sched.dayAt', { day: weekdayOf(t, lang), time: hhmm(t, lang) })
  return shortDate(t, lang)
}

/** "9s", "5 min", and with `hours` "1 h 35 min" (from 90 minutes). */
export function durationText(ms: number, tf: TFunction, hours = false): string {
  const s = Math.round(ms / 1000)
  if (s < 90) return tf('cron.duration.seconds', { n: Math.max(1, s) })
  const m = Math.round(s / 60)
  return !hours || m < 90 ? tf('cron.duration.minutes', { n: m }) : tf('cron.duration.hoursMinutes', { h: Math.floor(m / 60), m: m % 60 })
}
