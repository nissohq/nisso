import { takeCronFilter } from './cronUtil'
import { inHungarian } from '../test-hungarian'
import { getI18n } from 'react-i18next'
const t = getI18n().t.bind(getI18n())
import type { CronJob } from '../../shared/cron'
import { jobState, scheduleText, statusLine } from './cronText'
import type { RunItem } from './runsData'

// The Hungarian wording of this module; the English one is covered by the component tests and i18n.en.test.tsx.
inHungarian()

const job = (over: Partial<CronJob> = {}, expr = '0 9 * * *'): CronJob => ({
  id: 'a', name: 'a', prompt: '', schedule: { kind: 'cron', expr, display: expr }, schedule_display: expr,
  enabled: true, state: 'scheduled', next_run_at: null, last_run_at: null, last_error: null, latest_execution: null,
  profile: 'ember', profile_name: 'ember', is_default_profile: false, ...over
})
const at = (expr: string) => scheduleText(job({}, expr), t, 'hu')

test('common schedules in words', () => {
  expect(at('0 9 * * *')).toBe('Minden nap 9:00')
  expect(at('30 7 * * 1-5')).toBe('Hétköznap 7:30')
  expect(at('30 7 * * 1,2,3,4,5')).toBe('Hétköznap 7:30')
  expect(at('0 8 * * 1')).toBe('Hétfőnként 8:00')
  expect(at('0 8 * * 0')).toBe('Vasárnaponként 8:00')
  expect(at('0 8 * * 7')).toBe('Vasárnaponként 8:00')
  expect(at('0 13 * * 1,3,5')).toBe('Hétfő, szerda, péntek 13:00')
  expect(at('0 13 * * 5,3,1')).toBe('Hétfő, szerda, péntek 13:00')
  expect(at('0 * * * *')).toBe('Óránként')
  expect(at('*/30 * * * *')).toBe('30 percenként')
  expect(at('5 14 * * 0-6')).toBe('Minden nap 14:05')
})

test('unknown or complex expressions stay raw', () => {
  for (const e of ['0 9,17 * * *', '0 9 1 * *', '0 9 * 6 *', '*/7 9 * * *', '0 9 * * 1-3', '0 9 * * MON', 'every 2h', '0 9 * *', '15 * * * *', '0 25 * * *']) expect(at(e)).toBe(e)
})

test('non-cron schedules show the server display text', () => {
  expect(scheduleText(job({ schedule: { kind: 'interval', expr: '', display: 'every 30m' }, schedule_display: 'every 30m' }), t, 'hu')).toBe('every 30m')
})

const run = (over: Partial<RunItem>): RunItem => ({ id: 'r', jobId: 'a', jobName: 'a', profile: 'ember', at: 0, end: null, status: 'ok', preview: '', error: null, sessionId: null, raw: {} as RunItem['raw'], ...over })
const NOW = new Date(2026, 11, 9, 12, 0).getTime() // Wed 2026-12-09 12:00
const sec = (d: Date) => d.getTime() / 1000

test('statusLine: enabled, paused, never ran', () => {
  const j = job({ last_run_at: sec(new Date(2026, 11, 9, 9, 0)) })
  expect(statusLine(j, NOW, t, 'hu')).toBe('Bekapcsolva · utoljára ma 9:00 · következő holnap 9:00')
  expect(statusLine(job({ enabled: false, last_run_at: sec(new Date(2026, 11, 7, 11, 0)) }, '0 11 * * *'), NOW, t, 'hu')).toBe('Szüneteltetve · utoljára hétfő 11:00')
  expect(statusLine(job(), NOW, t, 'hu')).toBe('Bekapcsolva · még nem futott · következő holnap 9:00')
  expect(statusLine(job({ enabled: false }), NOW, t, 'hu')).toBe('Szüneteltetve · még nem futott')
})

test('jobState: failed / on / paused / running', () => {
  expect(jobState(job(), null)).toBe('on')
  expect(jobState(job({ enabled: false }), [])).toBe('paused')
  expect(jobState(job({ last_error: 'boom' }), null)).toBe('failed')
  expect(jobState(job(), [run({ at: 2, status: 'bad' }), run({ at: 1, status: 'ok' })])).toBe('failed')
  expect(jobState(job({ last_error: 'stale' }), [run({ at: 2, status: 'ok' })])).toBe('on')
  expect(jobState(job({ enabled: false, last_error: 'x' }), [])).toBe('paused')
  expect(jobState(job(), [run({ at: 3, status: 'live' }), run({ at: 2, status: 'bad' })])).toBe('running')
  expect(jobState(job({ latest_execution: { id: 'e', status: 'running', claimed_at: 1, error: null } }), [])).toBe('running')
  expect(jobState(job(), [run({ jobId: 'other', status: 'bad' })])).toBe('on')
})

test('Home hands over the Failed filter once', () => {
  localStorage.setItem('nisso.cron.filter', 'bad')
  expect(takeCronFilter()).toBe('bad')
  expect(takeCronFilter()).toBe('on')
})
