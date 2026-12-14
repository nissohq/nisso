import { CronSchedule } from '../cron/CronSchedule'
import '../cron/cron.css'

/** The schedule page (list / calendar). The phone has its own screen, `mobile/CronScreen`. */
export function Cron() {
  return <CronSchedule />
}
