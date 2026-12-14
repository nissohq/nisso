import { inHungarian } from '../test-hungarian'
import { messageTime } from './messageTime'

// The Hungarian wording of this module; the English one is covered by the component tests and i18n.en.test.tsx.
inHungarian()

// Local wall clock: 2026-12-09 15:00 (a Wednesday).
const NOW = new Date(2026, 11, 9, 15, 0, 0).getTime()
const at = (d: Date) => Math.floor(d.getTime() / 1000)

test('under a minute is "most", under an hour "N perce"', () => {
  expect(messageTime(NOW / 1000 - 10, NOW)).toBe('most')
  expect(messageTime(NOW / 1000 - 5 * 60, NOW)).toBe('5 perce')
  expect(messageTime(NOW / 1000 - 59 * 60, NOW)).toBe('59 perce')
})

test('earlier today is the clock time', () => {
  expect(messageTime(at(new Date(2026, 11, 9, 9, 5)), NOW)).toBe('9:05')
  expect(messageTime(at(new Date(2026, 11, 9, 12, 47)), NOW)).toBe('12:47')
})

test('the previous calendar day is "tegnap", even 16 hours ago', () => {
  expect(messageTime(at(new Date(2026, 11, 8, 23, 50)), NOW)).toBe('tegnap')
  expect(messageTime(at(new Date(2026, 11, 8, 0, 10)), NOW)).toBe('tegnap')
})

test('older this year is a short Hungarian date, another year adds the year', () => {
  expect(messageTime(at(new Date(2026, 11, 7, 10, 0)), NOW)).toBe('dec. 7.')
  expect(messageTime(at(new Date(2026, 8, 30, 10, 0)), NOW)).toBe('szept. 30.')
  expect(messageTime(at(new Date(2026, 4, 1, 10, 0)), NOW)).toBe('máj. 1.')
  expect(messageTime(at(new Date(2025, 11, 31, 10, 0)), NOW)).toBe('2025. dec. 31.')
})

test('a timestamp from the future (clock skew) reads "most"', () => {
  expect(messageTime(NOW / 1000 + 120, NOW)).toBe('most')
})
