import { useEffect, useState } from 'react'
import type { CronJob } from '../../shared/cron'
import type { StuckTask } from '../../shared/home'
import { taskOfQuestion, type InboxItem } from '../../shared/inbox'
import { failedJobs } from '../cron/cronUtil'
import { useT } from '../i18n/I18nProvider'
import { useBotList } from '../hooks/useBotNames'

// The desktop Home intervals.
const BOT_POLL_MS = 15_000
const STUCK_POLL_MS = 60_000
const CRON_POLL_MS = 60_000

function usePolled<T>(load: () => Promise<T>, ms: number): T | null {
  const [value, setValue] = useState<T | null>(null)
  useEffect(() => {
    let live = true
    const run = (): void =>
      void Promise.resolve()
        .then(load)
        .then((v) => live && setValue(v))
        .catch(() => {})
    run()
    const t = setInterval(run, ms)
    return () => {
      live = false
      clearInterval(t)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ms])
  return value
}

/** One compact row: stuck tasks, failed crons, working bots. Zero counts are omitted; all zero hides the row. */
export function StatusStrip({ items }: { items: InboxItem[] }) {
  const { t: tr } = useT()
  const api = window.nisso
  const { bots } = useBotList(BOT_POLL_MS)
  const stuck = usePolled<StuckTask[]>(async () => (await api.stuckTasks()) ?? [], STUCK_POLL_MS)
  const crons = usePolled<CronJob[]>(async () => failedJobs((await api.cronJobs('all')) ?? []), CRON_POLL_MS)
  // Tasks already in the inbox are not counted twice (as on the desktop Home), nor those that a question there is about.
  const inbox = new Set(items.flatMap((i) => {
    const q = taskOfQuestion(i)
    return q ? [i.key, `kanban:${q.board}:${q.taskId}`] : [i.key]
  }))
  const nStuck = (stuck ?? []).filter((t) => !inbox.has(`kanban:${t.board}:${t.id}`)).length
  const nCron = crons?.length ?? 0
  const nWorking = (bots ?? []).filter((b) => b.state === 'working').length
  const parts = [
    nStuck > 0 && { k: 'stuck', text: tr('mobile.strip.stuck', { count: nStuck }) },
    nCron > 0 && { k: 'cron', text: tr('mobile.strip.failedCron', { count: nCron }) },
    nWorking > 0 && { k: 'bots', text: tr('mobile.strip.working', { count: nWorking }) }
  ].filter(Boolean) as { k: string; text: string }[]
  if (parts.length === 0) return null
  return (
    <div className="m-strip" role="status">
      {parts.map((p) => (
        <span key={p.k}>{p.text}</span>
      ))}
    </div>
  )
}
