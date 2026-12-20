import { secs } from './run'

test('secs rounds like toFixed(1) and uses the language decimal separator', () => {
  expect(secs(150)).toBe('0.1s')
  expect(secs(1250)).toBe('1.3s')
  expect(secs(1234567)).toBe('1234.6s')
  expect(secs(undefined)).toBe('')
})
