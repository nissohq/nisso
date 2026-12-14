import { afterEach, expect, test } from 'vitest'
import { isAttentive, setMobileVisible } from './attention'

afterEach(() => setMobileVisible(() => false))

test('not attentive when nothing is visible', () => {
  expect(isAttentive(() => false)).toBe(false)
})

test('attentive when only a phone is visible', () => {
  setMobileVisible(() => true)
  expect(isAttentive(() => false)).toBe(true)
})

test('attentive when the desktop is focused', () => {
  expect(isAttentive(() => true)).toBe(true)
})
