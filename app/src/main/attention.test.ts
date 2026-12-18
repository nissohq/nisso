import { afterEach, expect, test } from 'vitest'
import type { BrowserWindow } from 'electron'
import { desktopFocused, isAttentive, setMobileVisible } from './attention'
import { markEdgeWindow } from './edge/edge-window'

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

const focused = (over: object = {}) =>
  ({ webContents: {}, isDestroyed: () => false, isVisible: () => true, isMinimized: () => false, isFocused: () => true, ...over }) as unknown as BrowserWindow

test('a focused Nisso window counts as looking, the edge tab and its chat do not', () => {
  const edge = focused()
  markEdgeWindow(edge)
  expect(desktopFocused([focused()])).toBe(true)
  expect(desktopFocused([edge])).toBe(false)
  expect(desktopFocused([edge, focused({ isFocused: () => false })])).toBe(false)
  expect(desktopFocused([focused({ isVisible: () => false }), focused({ isMinimized: () => true }), focused({ isDestroyed: () => true })])).toBe(false)
})
