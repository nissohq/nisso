import { inHungarian } from '../test-hungarian'
import { getI18n } from 'react-i18next'
const t = getI18n().t.bind(getI18n())
process.env.TZ = 'Europe/Budapest'
import type { CronJob } from '../../shared/cron'
import { dayBlocks, topOf, weekStartOf, rangeLabel } from './cronCal'
import { addDays } from './dateLabels'
import type { RunItem } from './runsData'

// The Hungarian wording of this module; the English one is covered by the component tests and i18n.en.test.tsx.
inHungarian()

const mk = (id: string, expr: string, over: Partial<CronJob> = {}): CronJob => ({
  id, name: id, prompt: '', schedule: { kind: 'cron', expr, display: expr }, schedule_display: expr,
  enabled: true, state: 'scheduled', next_run_at: null, last_run_at: null, last_error: null, latest_execution: null,
  profile: 'ember', profile_name: 'ember', is_default_profile: false, ...over
})
const run = (jobId: string, at: number, status: RunItem['status'] = 'ok'): RunItem => ({ id: `r${at}`, jobId, jobName: jobId, profile: 'ember', at, end: null, status, preview: '', error: null, sessionId: null, raw: {} as RunItem['raw'] })
const D = (y: number, m: number, d: number, h = 0, mi = 0) => new Date(y, m - 1, d, h, mi).getTime()

test('the test zone has a DST change', () => {
  expect(new Date(2026, 2, 28).getTimezoneOffset()).not.toBe(new Date(2026, 2, 30).getTimezoneOffset())
})

test('a known run lands at the right day and piper', () => {
  const day = D(2026, 12, 9)
  const [b] = dayBlocks([mk('a', '0 9 * * *')], [run('a', D(2026, 12, 9, 9, 30))], day, D(2026, 12, 9, 12))
  expect(b.top).toBe(9.5 * 56)
  expect(b.past).toBe(true)
  expect(dayBlocks([mk('a', '0 9 * * *')], [run('a', D(2026, 12, 9, 9, 30))], D(2026, 12, 10), D(2026, 12, 9, 12)).filter((x) => x.past)).toHaveLength(0)
})

test('a 23:30 run belongs to its own day, not the next', () => {
  const jobs = [mk('a', '30 23 * * *')]
  const r = [run('a', D(2026, 12, 8, 23, 30))]
  const now = D(2026, 12, 9, 12)
  expect(dayBlocks(jobs, r, D(2026, 12, 8), now)[0].top).toBe(topOf(D(2026, 12, 8, 23, 30)))
  expect(dayBlocks(jobs, r, D(2026, 12, 8), now)[0].top).toBe(23.5 * 56)
  expect(dayBlocks(jobs, r, D(2026, 12, 9), now).filter((b) => b.past)).toHaveLength(0)
})

test('DST week: the 9:00 fire stays at 9 o\'clock on both sides of the change', () => {
  const jobs = [mk('a', '0 9 * * *')]
  const monday = weekStartOf(D(2026, 3, 30, 12)) // week of the spring change (Sun 2026-03-29)
  expect(monday).toBe(D(2026, 3, 30))
  const sunday = addDays(monday, -1)
  expect(sunday).toBe(D(2026, 3, 29))
  const now = D(2026, 3, 20, 12)
  for (const d of [addDays(monday, -2), sunday, monday, addDays(monday, 1)]) {
    const [b] = dayBlocks(jobs, [], d, now)
    expect(new Date(b.at).getHours()).toBe(9)
    expect(b.top).toBe(9 * 56)
  }
  // autumn: Sunday 2026-10-25
  const aut = weekStartOf(D(2026, 10, 25, 12))
  expect(aut).toBe(D(2026, 10, 19))
  for (let i = 0; i < 7; i++) expect(dayBlocks(jobs, [], addDays(aut, i), D(2026, 10, 1))[0].top).toBe(9 * 56)
})

test('weeks start on Monday, also from a Sunday', () => {
  expect(weekStartOf(D(2026, 12, 13, 15))).toBe(D(2026, 12, 7))
  expect(weekStartOf(D(2026, 12, 7, 0))).toBe(D(2026, 12, 7))
})

test('a paused job has no future blocks; its past runs stay; fires before now are not repeated', () => {
  const day = D(2026, 12, 10)
  expect(dayBlocks([mk('a', '0 9 * * *', { enabled: false })], [], day, D(2026, 12, 9, 12))).toHaveLength(0)
  const past = dayBlocks([mk('a', '0 9 * * *', { enabled: false })], [run('a', D(2026, 12, 9, 9))], D(2026, 12, 9), D(2026, 12, 9, 12))
  expect(past).toHaveLength(1)
  expect(dayBlocks([mk('a', '0 9 * * *')], [], D(2026, 12, 9), D(2026, 12, 9, 12))).toHaveLength(0)
})

test('failed runs are flagged; overlapping blocks share lanes', () => {
  const jobs = [mk('a', '0 9 * * *'), mk('b', '15 9 * * *')]
  const r = [run('a', D(2026, 12, 9, 9), 'bad'), run('b', D(2026, 12, 9, 9, 15))]
  const bl = dayBlocks(jobs, r, D(2026, 12, 9), D(2026, 12, 9, 12))
  expect(bl.map((b) => b.failed)).toEqual([true, false])
  expect(bl.map((b) => [b.lane, b.lanes])).toEqual([[0, 2], [1, 2]])
})

test('range labels', () => {
  expect(rangeLabel(D(2026, 12, 7), 7, t, 'hu')).toBe('december 7–13.')
  expect(rangeLabel(D(2026, 11, 30), 7, t, 'hu')).toBe('nov. 30. – dec. 6.')
  expect(rangeLabel(D(2026, 12, 9), 1, t, 'hu')).toBe('december 9.')
})
