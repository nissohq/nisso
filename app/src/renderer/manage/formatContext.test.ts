import { formatContext } from './formatContext'

test('formatContext', () => {
  expect(formatContext(0)).toBe('')
  expect(formatContext(NaN)).toBe('')
  expect(formatContext(-5)).toBe('')
  expect(formatContext(500)).toBe('500')
  expect(formatContext(200000)).toBe('200k')
})
