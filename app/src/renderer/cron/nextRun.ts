import type { CronJob } from '../../shared/cron'
import { occurrencesOn } from './cronExpr'
import { addDays, startOfDay } from './dateLabels'
import { toMs } from './runsData'

const LOOKAHEAD_DAYS = 8

/** Earliest upcoming fire of an enabled job (cron expression over the next 8 days, else the server's next_run_at). */
export function nextRunAt(j: CronJob, now: number): number | null {
  if (j.schedule?.kind === 'cron') {
    for (let i = 0; i < LOOKAHEAD_DAYS; i++) {
      const slots = occurrencesOn(j.schedule.expr, new Date(addDays(startOfDay(now), i)))
      if (!slots) break
      const hit = slots.map((d) => d.getTime()).find((t) => t > now)
      if (hit) return hit
    }
  }
  const n = toMs(j.next_run_at)
  return n > now ? n : null
}
