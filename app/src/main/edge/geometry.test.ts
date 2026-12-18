// @vitest-environment node
import { expect, test } from 'vitest'
import { DEFAULT_PLACE, chatRect, displayOf, dropChat, dropTab, tabRect, type Display, type EdgePlace } from './geometry'

const main: Display = { id: 1, workArea: { x: 0, y: 25, width: 1440, height: 875 } }
const second: Display = { id: 2, workArea: { x: 1440, y: 0, width: 1920, height: 1080 } }
const at = (p: Partial<EdgePlace>): EdgePlace => ({ ...DEFAULT_PLACE, ...p })
const inside = (r: { x: number; y: number; width: number; height: number }, d: Display): boolean =>
  r.x >= d.workArea.x && r.y >= d.workArea.y && r.x + r.width <= d.workArea.x + d.workArea.width && r.y + r.height <= d.workArea.y + d.workArea.height

test('the tab stands at the right edge, vertically centred, at first', () => {
  expect(tabRect(DEFAULT_PLACE, main, 258)).toEqual({ x: 1394, y: 334, width: 46, height: 258 })
  expect(tabRect(at({ side: 'left' }), main, 258).x).toBe(0)
  expect(tabRect(at({ side: 'left' }), second, 258).x).toBe(1440)
})

test('a tall tab is at most 70% of the work area, and never leaves it', () => {
  expect(tabRect(DEFAULT_PLACE, main, 5000).height).toBe(Math.round(875 * 0.7))
  expect(inside(tabRect(at({ y: 0 }), main, 258), main)).toBe(true)
  expect(inside(tabRect(at({ y: 1 }), main, 258), main)).toBe(true)
})

test('the chat stands next to the tab, on its inner side', () => {
  const right = tabRect(DEFAULT_PLACE, main, 258)
  expect(chatRect(DEFAULT_PLACE, main, right)).toEqual({ x: right.x - 10 - 372, y: 334 + 129 - 238, width: 372, height: 476 })
  const left = tabRect(at({ side: 'left' }), main, 258)
  expect(chatRect(at({ side: 'left' }), main, left).x).toBe(46 + 10)
  for (const y of [0, 1]) expect(inside(chatRect(at({ y }), main, tabRect(at({ y }), main, 258)), main)).toBe(true)
})

test('a moved chat that would now stand off the display is brought back', () => {
  const p = at({ chat: { x: 5000, y: -300 } })
  expect(inside(chatRect(p, main, tabRect(p, main, 258)), main)).toBe(true)
})

test('the tab keeps its side and height on the main display when its own is gone', () => {
  const p = at({ displayId: 2, side: 'left', y: 0.8 })
  expect(displayOf(p, [main, second], 1)).toBe(second)
  expect(displayOf(p, [main], 1)).toBe(main)
  const r = tabRect(p, displayOf(p, [main], 1), 200)
  expect(r).toEqual({ x: 0, y: 25 + Math.round(0.8 * 875) - 100, width: 46, height: 200 })
})

test('let go, the tab snaps to the nearer side of the display under the cursor, the chat next to it again', () => {
  expect(dropTab(at({ chat: { x: 5, y: 5 } }), { x: 1500, y: 540 }, 540, [main, second])).toEqual({ displayId: 2, side: 'left', y: 0.5, chat: null })
  expect(dropTab(DEFAULT_PLACE, { x: 900, y: 25 }, -100, [main, second])).toEqual({ displayId: 1, side: 'right', y: 0, chat: null })
})

test('let go between two displays, it takes the nearest one', () => {
  expect(dropTab(DEFAULT_PLACE, { x: 700, y: 950 }, 950, [main]).displayId).toBe(1)
})

test('a moved chat comes back to where it was put', () => {
  const r = { x: 200, y: 300, width: 372, height: 476 }
  const p = dropChat(DEFAULT_PLACE, r, main)
  expect(chatRect(p, main, tabRect(p, main, 258))).toEqual(r)
})

test('a chat that was moved to another display stays there', () => {
  const r = { x: 2000, y: 300, width: 372, height: 476 }
  const p = dropChat(DEFAULT_PLACE, r, main)
  expect(chatRect(p, main, tabRect(p, main, 258), [main, second])).toEqual(r)
  expect(inside(chatRect(p, main, tabRect(p, main, 258), [main]), main)).toBe(true)
})
