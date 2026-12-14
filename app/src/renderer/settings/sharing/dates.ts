import { formatDate, formatTime } from '../../../shared/i18n/format'
import type { Lang } from '../../../shared/i18n'

export type Until = 'never' | 'day' | 'week' | 'month' | 'date'
const DAY = 86_400_000

/** Until when a guest may come in, counted from `now`; null: for ever; undefined: `date` (yyyy-mm-dd) is not a day. */
export function untilOf(until: Until, date: string, now: number): number | null | undefined {
  if (until === 'never') return null
  if (until === 'day') return now + DAY
  if (until === 'week') return now + 7 * DAY
  if (until === 'month') {
    const d = new Date(now)
    const month = d.getMonth() + 1
    d.setMonth(month)
    if (d.getMonth() !== month % 12) d.setDate(0) // the 31st of a month that has none
    return d.getTime()
  }
  const at = date ? new Date(`${date}T23:59:59.999`).getTime() : NaN
  return Number.isNaN(at) ? undefined : at
}

/** "jan. 10.", with the year when it is another one. */
export function dayText(ms: number, lang: Lang): string {
  const d = new Date(ms)
  return formatDate(d, lang, d.getFullYear() === new Date().getFullYear() ? 'shortMonth' : 'shortYear')
}

export const momentText = (ms: number, lang: Lang): string => `${dayText(ms, lang)} ${formatTime(new Date(ms), lang)}`
