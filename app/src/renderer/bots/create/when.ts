import { liveLang, translateLive } from '../../../shared/i18n/errors'
import { nextOccurrences, parseCron } from '../../cron/cronExpr'
import { clockOf, shortDate, weekdayOf } from '../../cron/dateLabels'

/** "Mon, Dec 14, 8:00" — the next run of a cron expression. */
export function describeNext(expr: string, now: Date = new Date()): string {
  try {
    const parsed = parseCron(expr)
    if (!parsed) return '–'
    const [t] = nextOccurrences(expr, now, 1)
    if (!t) return '–'
    const lang = liveLang()
    const at = new Date(t).getTime()
    return translateLive('bots.wizard.nextRun', { date: shortDate(at, lang), weekday: weekdayOf(at, lang), time: clockOf(at, lang) })
  } catch {
    return '–'
  }
}
