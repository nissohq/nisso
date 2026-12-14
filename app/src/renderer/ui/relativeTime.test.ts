import { inHungarian } from '../test-hungarian'
import { relativeTime } from './relativeTime'

// The Hungarian wording of this module; the English one is covered by the component tests and i18n.en.test.tsx.
inHungarian()

const NOW = 1_700_000_000_000
const ago = (sec: number) => relativeTime(NOW / 1000 - sec, NOW)

test('hungarian relative time', () => {
  expect(ago(5)).toBe('most')
  expect(ago(5 * 60)).toBe('5 perce')
  expect(ago(2 * 3600)).toBe('2 órája')
  expect(ago(30 * 3600)).toBe('tegnap')
  expect(ago(3 * 86400)).toBe('3 napja')
  expect(ago(60 * 86400)).toMatch(/\d{4}/)
})
