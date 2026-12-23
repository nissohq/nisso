import { APP_VERSION } from '../shared/app-version'
import { isRunning } from '../shared/cron-status'
import type { CronJob } from '../shared/cron'
import type { BotStatus } from '../shared/home'
import type { InboxItem } from '../shared/inbox'
import { botsOf, waitingItems, type MachineState, type OtherWork } from '../shared/machines-inbox'

export interface MachineStateDeps {
  items(): InboxItem[]
  nameOf(bot: string): string
  /** Turns of conversations that run now. */
  turns(): number
  bots(): Promise<BotStatus[]>
  jobs(): Promise<CronJob[]>
  work?(): OtherWork | null
}

/** Whether a bot is at work here: in a conversation, on a task or in a job. Null: the engine did not say. */
async function busyNow(d: MachineStateDeps): Promise<boolean | null> {
  if (d.turns() > 0) return true
  try {
    const [bots, jobs] = await Promise.all([d.bots(), d.jobs()])
    return bots.some((b) => b.state === 'working') || jobs.some(isRunning)
  } catch {
    return null
  }
}

/** What this server tells the owner's Mac of itself: what waits here, and whether it may be updated now. */
export async function machineState(d: MachineStateDeps): Promise<MachineState> {
  const items = waitingItems(d.items())
  const names: Record<string, string> = {}
  const work = d.work?.() ?? null
  for (const bot of botsOf(items, work)) names[bot] = d.nameOf(bot)
  return { v: 1, app: APP_VERSION, busy: await busyNow(d), items, names, ...(work ? { work } : {}) }
}
