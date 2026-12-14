import type { SessionListItem } from '../../../../shared/chat'
import { durationLabel, runMark, runPreview } from './runs'

const at = (h: number, m: number) => new Date(2026, 11, 9, h, m).getTime() / 1000
const run = (over: Partial<SessionListItem>): SessionListItem => ({ id: 'r', title: 'T', preview: null, lastActive: 1, source: 'cron', profile: 'nim', ...over })

test('durations read like the mockup', () => {
  expect(durationLabel(45)).toBe('45s')
  expect(durationLabel(220)).toBe('3m 40s')
  expect(durationLabel(120)).toBe('2m')
  expect(durationLabel(5940)).toBe('1h 39m')
})

test('a scheduled run: ✓ and "Scheduled · 7:00 AM · 3m 40s"', () => {
  const r = run({ startedAt: at(7, 0), endedAt: at(7, 0) + 220, endReason: 'completed' })
  expect(runMark(r)).toMatchObject({ glyph: '✓', tone: 'ok' })
  expect(runPreview(r)).toBe('Scheduled · 7:00 AM · 3m 40s')
})

test('a failed kanban run is ✗; a running one ●; a row without run info has no mark', () => {
  expect(runMark(run({ source: 'kanban', startedAt: 1, endedAt: 2, endReason: 'error' }))).toMatchObject({ glyph: '✗', tone: 'bad' })
  const live = run({ source: 'kanban', startedAt: at(9, 2), endedAt: null })
  expect(runMark(live)).toMatchObject({ tone: 'live' })
  expect(runPreview(live)).toBe('Kanban · 9:02 AM · running')
  expect(runMark(run({}))).toBeNull()
})
