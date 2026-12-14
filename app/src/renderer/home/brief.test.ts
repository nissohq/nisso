import type { CronJob, CronRun } from '../../shared/cron'
import type { BotStatus } from '../../shared/home'
import type { InboxItem } from '../../shared/inbox'
import { formatDate } from '../../shared/i18n/format'
import type { RunItem } from '../cron/runsData'
import { getI18n } from 'react-i18next'
import { awayDelta, awayLine, botCounts, collapsedLine, overflow, routinesToday, AWAY_LOOKBACK_S } from './brief'

const job = (id: string, expr: string): CronJob => ({
  id, name: `job-${id}`, prompt: 'p', schedule: { kind: 'cron', expr, display: expr }, schedule_display: expr,
  enabled: true, state: 'scheduled', next_run_at: null, last_run_at: null, last_error: null, latest_execution: null,
  profile: 'default', profile_name: 'default', is_default_profile: true
})
const run = (id: string, at: number, status: RunItem['status']): RunItem =>
  ({ id, jobId: 'a', jobName: 'job-a', profile: 'default', at, end: null, status, preview: '', error: null, sessionId: null, raw: {} as CronRun })
const item = (key: string, kind: InboxItem['kind'], extra: Partial<InboxItem> = {}): InboxItem => ({ key, kind, title: key, who: 'x', at: 0, ...extra })

test('formatDate day style gives the long Hungarian date', () => {
  expect(formatDate(new Date(2026, 11, 8, 10), 'hu', 'day')).toBe('december 8., kedd')
})

test('routinesToday counts today only', () => {
  const at = (d: number, h: number, m = 0) => new Date(2026, 11, d, h, m).getTime()
  const runs = [run('y', at(7, 23, 59), 'bad'), run('a', at(8, 1), 'ok'), run('b', at(8, 7), 'bad'), run('c', at(8, 9), 'live')]
  const r = routinesToday([job('j', '0 18 * * *')], runs, at(8, 10))
  expect(r).toMatchObject({ ok: 1, failed: 0, live: 1, upcoming: 1 })
  expect(r.failing).toHaveLength(0)
})

test('botCounts treats stuck bots as standing and counts stuck tasks from inbox', () => {
  const bots = [{ state: 'working' }, { state: 'idle' }, { state: 'stuck' }] as BotStatus[]
  const items = [item('s1', 'stuck'), item('s2', 'stuck', { closed: { at: 1, reason: 'released' } })]
  expect(botCounts(bots, items)).toEqual({ working: 1, idle: 2, stuckTasks: 1 })
})

test('awayDelta looks back at most 16 hours', () => {
  const now = 1_800_000_000
  const items = [
    item('old', 'done', { at: now - 17 * 3600, closed: { at: now - 17 * 3600, reason: 'answered' } }),
    item('new', 'done', { at: now - 7200, closed: { at: now - 2 * 3600, reason: 'answered' } })
  ]
  expect(awayDelta(items, now - 20 * 3600, now).closed).toBe(1)
  expect(AWAY_LOOKBACK_S).toBe(57600)
})

test('awayDelta counts info from before midnight inside the away window', () => {
  const now = new Date(2026, 11, 9, 9, 0).getTime() / 1000
  const items = [item('late', 'done', { at: now - 10 * 3600 }), item('older', 'done', { at: now - 20 * 3600 })]
  expect(awayDelta(items, now - 12 * 3600, now).newInfo).toBe(1)
})

const t = getI18n().t.bind(getI18n())

test('awayLine', () => {
  expect(awayLine({ newTodo: 2, newInfo: 5, closed: 3 }, t)).toBe('While you were away: 2 new to-dos, 5 updates, 3 closed')
  expect(awayLine({ newTodo: 0, newInfo: 0, closed: 0 }, t)).toBe('While you were away: nothing new.')
})

test('collapsedLine', () => {
  const r = (ok: number, failed: number) => ({ ok, failed, live: 0, upcoming: 0, failing: [] })
  expect(collapsedLine(3, r(12, 1), t)).toBe('3 waiting for you · 1 routine failed')
  expect(collapsedLine(3, r(12, 1), t)).not.toMatch(/rendben/)
  expect(collapsedLine(0, r(4, 0), t)).toBe('Nothing needs you · 4 routines ok')
  expect(collapsedLine(2, null, t)).toBe('2 waiting for you')
})

test('overflow keeps six', () => {
  const o = overflow([1, 2, 3, 4, 5, 6, 7, 8])
  expect(o.shown).toHaveLength(6)
  expect(o.more).toBe(2)
})

test('routinesToday counts a job whose last run failed on an earlier day as failing', () => {
  const bad = { ...job('j', '0 18 * * *'), last_error: 'Timeout' }
  const r = routinesToday([bad, job('k', '0 18 * * *')], [], new Date(2026, 11, 8, 10).getTime())
  expect(r.failed).toBe(1)
  expect(r.failing.map((j) => j.id)).toEqual(['j'])
})
