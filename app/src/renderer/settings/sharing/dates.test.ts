import { untilOf } from './dates'

test('a month later is the same day, or the last one of a shorter month', () => {
  const at = (y: number, m: number, d: number) => new Date(y, m, d, 10).getTime()
  expect(untilOf('month', '', at(2026, 11, 11))).toBe(at(2027, 0, 11))
  expect(untilOf('month', '', at(2027, 0, 31))).toBe(at(2027, 1, 28))
})

test('never, a broken date', () => {
  expect(untilOf('never', '', 1)).toBeNull()
  expect(untilOf('date', '', 1)).toBeUndefined()
  expect(untilOf('date', '2026-13-45', 1)).toBeUndefined()
})
