import { inHungarian } from '../test-hungarian'
import { getI18n } from 'react-i18next'
const t = getI18n().t.bind(getI18n())
import { describeCron, occurrencesOn } from './cronExpr'

const day = new Date(2026, 10, 24) // Tuesday
const hm = (ds: Date[] | null) => ds?.map((d) => `${d.getHours()}:${d.getMinutes()}`)

test('expands lists, ranges and steps on a matching day', () => {
  expect(hm(occurrencesOn('0 9 * * *', day))).toEqual(['9:0'])
  expect(hm(occurrencesOn('0 8,12 * * *', day))).toEqual(['8:0', '12:0'])
  expect(occurrencesOn('*/15 7-22 * * *', day)).toHaveLength(16 * 4)
  expect(occurrencesOn('*/10 * * * *', day)).toHaveLength(144)
})

test('day-of-week and day-of-month filters', () => {
  expect(occurrencesOn('0 9 * * 1', day)).toEqual([])
  expect(hm(occurrencesOn('0 18 * * 2', day))).toEqual(['18:0'])
  expect(occurrencesOn('0 10 1 * *', day)).toEqual([])
  expect(hm(occurrencesOn('0 10 24 11 *', day))).toEqual(['10:0'])
  expect(hm(occurrencesOn('0 18 * * 7', new Date(2026, 10, 29)))).toEqual(['18:0']) // 7 = Sunday
})

test('unparseable expressions give null', () => {
  expect(occurrencesOn('every 5m', day)).toBeNull()
  expect(occurrencesOn('61 * * * *', day)).toBeNull()
})

test('describeCron reads common shapes in Hungarian', () => {
  expect(describeCron('*/20 * * * *', t, 'hu')).toBe('20 percenként')
  expect(describeCron('0 9 * * *', t, 'hu')).toBe('naponta 9:00')
  expect(describeCron('0 9 * * 1', t, 'hu')).toBe('hétfő 9:00')
  expect(describeCron('7 * * * *', t, 'hu')).toBe('óránként, :07')
  expect(describeCron('0 10 1 1,4,7,10 *', t, 'hu')).toBe('0 10 1 1,4,7,10 *')
})

import { buildCron, describePick, nextOccurrences, parsePick, type SchedulePick } from './cronExpr'

// The Hungarian wording of this module; the English one is covered by the component tests and i18n.en.test.tsx.
inHungarian()

test('buildCron for each kind', () => {
  expect(buildCron({ kind: 'minutes', every: 15 })).toBe('*/15 * * * *')
  expect(buildCron({ kind: 'hourly', minute: 5 })).toBe('5 * * * *')
  expect(buildCron({ kind: 'daily', time: '08:00' })).toBe('0 8 * * *')
  expect(buildCron({ kind: 'weekly', days: [1], time: '09:00' })).toBe('0 9 * * 1')
  expect(buildCron({ kind: 'weekly', days: [0, 3, 1], time: '09:30' })).toBe('30 9 * * 1,3,0')
  expect(buildCron({ kind: 'monthly', day: 1, time: '07:15' })).toBe('15 7 1 * *')
  expect(buildCron({ kind: 'custom', expr: ' 0 9 * * 1-5 ' })).toBe('0 9 * * 1-5')
})

test('parsePick inverts buildCron, unknown shapes are custom', () => {
  const picks: SchedulePick[] = [
    { kind: 'minutes', every: 15 }, { kind: 'hourly', minute: 5 }, { kind: 'daily', time: '08:00' },
    { kind: 'weekly', days: [1, 3], time: '09:00' }, { kind: 'monthly', day: 12, time: '07:15' }
  ]
  for (const p of picks) expect(parsePick(buildCron(p))).toEqual(p)
  expect(parsePick('0 9 * * 1-5')).toEqual({ kind: 'custom', expr: '0 9 * * 1-5' })
})

test('nextOccurrences returns n future dates in order', () => {
  const from = new Date(2026, 10, 25, 10, 42)
  const ds = nextOccurrences('0 9 * * 1', from, 3)
  expect(ds.map((d) => `${d.getMonth() + 1}.${d.getDate()} ${d.getHours()}:${d.getMinutes()}`)).toEqual(['11.30 9:0', '12.7 9:0', '12.14 9:0'])
  expect(ds.every((d) => d > from)).toBe(true)
  expect(nextOccurrences('nonsense', from, 3)).toEqual([])
})

test('describePick', () => {
  expect(describePick({ kind: 'weekly', days: [1], time: '09:00' }, t, 'hu')).toBe('Minden hétfőn 9:00')
  expect(describePick({ kind: 'weekly', days: [1, 3], time: '09:00' }, t, 'hu')).toBe('Minden hétfőn és szerdán 9:00')
  expect(describePick({ kind: 'daily', time: '08:05' }, t, 'hu')).toBe('Minden nap 8:05')
})
