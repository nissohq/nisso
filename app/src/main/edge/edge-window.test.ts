// @vitest-environment node
import { expect, test } from 'vitest'
import type { BrowserWindow } from 'electron'
import { dialogParent, isEdgeSender, isEdgeWindow, markEdgeWindow } from './edge-window'

const win = () => ({ webContents: {}, isDestroyed: () => false }) as unknown as BrowserWindow

test('an edge window is known by itself and by its page', () => {
  const edge = win()
  const other = win()
  markEdgeWindow(edge)
  expect([isEdgeWindow(edge), isEdgeSender(edge.webContents)]).toEqual([true, true])
  expect([isEdgeWindow(other), isEdgeSender(other.webContents)]).toEqual([false, false])
})

test('a dialog belongs to the focused window, else to the first one, never to an edge window', () => {
  const edge = win()
  const a = win()
  const b = win()
  markEdgeWindow(edge)
  expect(dialogParent(b, [edge, a, b])).toBe(b)
  expect(dialogParent(edge, [edge, a, b])).toBe(a)
  expect(dialogParent(null, [edge, a])).toBe(a)
  expect(dialogParent(edge, [edge])).toBeUndefined()
})
