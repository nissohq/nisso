// Whether a scheduled job or a board card of a bot runs now, for closing its browser tabs when that work ends (tidy.ts).
import type { CronJob } from '../../shared/cron'
import { isRunning } from '../../shared/cron-status'
import type { InboxItem } from '../../shared/inbox'
import type { EngineHttp } from '../engine-api/http'

const K = '/api/plugins/kanban'
const DEFAULT_PROFILE = 'default'

export interface JobsDeps {
  http: Pick<EngineHttp, 'get'>
  cronJobs(profile: string): Promise<CronJob[]>
}

/** Rejects when either cannot be read: an outage must not look like finished work. */
export async function jobRuns(profile: string, d: JobsDeps): Promise<boolean> {
  const cards = async (): Promise<boolean> => {
    const r = await d.http.get<{ boards?: { slug: string; archived?: boolean }[] }>(`${K}/boards`)
    if (!Array.isArray(r?.boards)) throw new Error('no board list')
    const found = await Promise.all(
      r.boards.filter((b) => !b.archived).map(async ({ slug }) => {
        const w = await d.http.get<{ workers?: { profile?: string | null; task_assignee?: string | null }[] }>(`${K}/workers/active`, { board: slug })
        if (!Array.isArray(w?.workers)) throw new Error('no worker list')
        return w.workers.some((x) => (x.profile ?? x.task_assignee) === profile)
      })
    )
    return found.includes(true)
  }
  const jobs = async (): Promise<boolean> => (await d.cronJobs(profile)).some((j) => (j.profile || DEFAULT_PROFILE) === profile && isRunning(j))
  const [a, b] = await Promise.all([cards(), jobs()])
  return a || b
}

/** The bot's question or blocked card from this work (`since`: ms) still waits for the owner. */
export const waitsForOwner = (items: InboxItem[], profile: string, since: number): boolean =>
  items.some((i) => !i.closed && i.at * 1000 >= since - 1000 && ((i.kind === 'ask' && i.ask?.expectsAnswer === true && i.ask.profile === profile) || (i.kind === 'blocked' && i.who === profile)))
