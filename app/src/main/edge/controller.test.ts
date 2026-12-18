// @vitest-environment node
import { expect, test, vi } from 'vitest'
import type { EdgeState, EdgeTarget } from '../../shared/edge'
import { EdgeController, type EdgeWin } from './controller'
import { DEFAULT_PLACE, type Display, type EdgePlace, type Rect } from './geometry'

const main: Display = { id: 1, workArea: { x: 0, y: 25, width: 1440, height: 875 } }
const second: Display = { id: 2, workArea: { x: 1440, y: 0, width: 1920, height: 1080 } }
const ember = { kind: 'bot', profile: 'ember' } as const
const nim = { kind: 'bot', profile: 'nim' } as const

function fakeWin() {
  let bounds: Rect = { x: 0, y: 0, width: 0, height: 0 }
  let dead = false
  return {
    calls: [] as string[],
    setBounds(r: Rect) { bounds = r; this.calls.push('bounds') },
    getBounds: () => bounds,
    showInactive() { this.calls.push('showInactive') },
    showFocused() { this.calls.push('showFocused') },
    hide() { this.calls.push('hide') },
    destroy() { dead = true },
    isDestroyed: () => dead
  }
}
type Fake = ReturnType<typeof fakeWin>

function setup() {
  const tabs: Fake[] = []
  const chats: Fake[] = []
  const sent: EdgeState[] = []
  let place: EdgePlace = DEFAULT_PLACE
  let displays = [main, second]
  let cursor = { x: 0, y: 0 }
  let moved: (r: Rect) => void = () => {}
  let gone: () => void = () => {}
  const d = {
    createTab: () => (tabs.push(fakeWin()), tabs.at(-1) as EdgeWin),
    createChat: (onMoved: (r: Rect) => void, onGone: () => void) => ((moved = onMoved), (gone = onGone), chats.push(fakeWin()), chats.at(-1) as EdgeWin),
    displays: () => displays,
    primaryId: () => 1,
    cursor: () => cursor,
    place: { get: () => place, set: (p: EdgePlace) => void (place = p) },
    send: (s: EdgeState) => void sent.push(s),
    chatGone: vi.fn(),
    openInApp: vi.fn((_t: EdgeTarget) => {}),
    leave: vi.fn((hide: () => void) => hide())
  }
  const c = new EdgeController(d)
  return { c, d, tabs, chats, sent, place: () => place, setCursor: (x: number, y: number) => void (cursor = { x, y }), setDisplays: (x: Display[]) => void (displays = x), moved: (r: Rect) => moved(r), gone: () => gone() }
}

test('switched on, only the tab is shown, without taking the focus', () => {
  const s = setup()
  s.c.setEnabled(true)
  s.c.setEnabled(true)
  expect(s.tabs).toHaveLength(1)
  expect(s.chats).toHaveLength(0)
  expect(s.tabs[0].calls.at(-1)).toBe('showInactive')
  expect(s.tabs[0].getBounds()).toMatchObject({ x: 1394, width: 46 })
})

test('nothing opens while it is switched off', () => {
  const s = setup()
  s.c.toggle(ember)
  expect(s.chats).toHaveLength(0)
  expect(s.c.state().open).toBeNull()
})

test('a click opens the chat next to the tab, another bot takes its place, the same one closes it', () => {
  const s = setup()
  s.c.setEnabled(true)
  s.c.tabHeight(258)
  s.c.toggle(ember)
  expect(s.chats[0].getBounds()).toEqual({ x: 1394 - 10 - 372, y: 225, width: 372, height: 476 })
  expect(s.chats[0].calls.at(-1)).toBe('showFocused')
  expect(s.sent.at(-1)).toEqual({ side: 'right', open: ember })
  const placed = s.chats[0].calls.filter((x) => x === 'bounds').length
  s.c.toggle(nim)
  expect(s.sent.at(-1)?.open).toEqual(nim)
  expect(s.chats[0].calls.filter((x) => x === 'bounds')).toHaveLength(placed)
  s.c.toggle(nim)
  expect(s.sent.at(-1)?.open).toBeNull()
  expect(s.chats[0].calls.at(-1)).toBe('hide')
  expect(s.d.leave).toHaveBeenCalledTimes(1)
  s.c.toggle({ kind: 'inbox' })
  expect(s.chats).toHaveLength(1)
  expect(s.d.chatGone).not.toHaveBeenCalled()
})

test('the tab grows with its bots', () => {
  const s = setup()
  s.c.setEnabled(true)
  s.c.tabHeight(258)
  expect(s.tabs[0].getBounds()).toEqual({ x: 1394, y: 334, width: 46, height: 258 })
  s.c.tabHeight(Number.NaN)
  expect(s.tabs[0].getBounds().height).toBe(258)
})

test('dragged, the tab follows the cursor and the chat waits; let go, both stand at the new side', () => {
  const s = setup()
  s.c.setEnabled(true)
  s.c.tabHeight(258)
  s.c.toggle(ember)
  s.moved({ x: 300, y: 300, width: 372, height: 476 })
  s.setCursor(1410, 400)
  s.c.drag('start')
  expect(s.chats[0].calls.at(-1)).toBe('hide')
  s.setCursor(200, 500)
  s.c.drag('move')
  expect(s.tabs[0].getBounds()).toEqual({ x: 1394 - 1210, y: 434, width: 46, height: 258 })
  s.c.drag('end')
  expect(s.place()).toMatchObject({ displayId: 1, side: 'left', chat: null })
  expect(s.tabs[0].getBounds()).toEqual({ x: 0, y: 434, width: 46, height: 258 })
  expect(s.sent.at(-1)).toEqual({ side: 'left', open: ember })
  expect(s.chats[0].getBounds().x).toBe(56)
  expect(s.chats[0].calls.at(-1)).toBe('showFocused')
})

test('only dragged, the focus goes back to where it was; a stray move does nothing', () => {
  const s = setup()
  s.c.setEnabled(true)
  const before = s.tabs[0].getBounds()
  s.c.drag('move')
  s.c.drag('end')
  expect(s.tabs[0].getBounds()).toEqual(before)
  expect(s.d.leave).not.toHaveBeenCalled()
  s.c.drag('start')
  s.c.drag('end')
  expect(s.d.leave).toHaveBeenCalledTimes(1)
})

test('where the owner puts the chat is kept, where the app puts it is not', () => {
  const s = setup()
  s.c.setEnabled(true)
  s.c.toggle(ember)
  s.moved(s.chats[0].getBounds())
  expect(s.place().chat).toBeNull()
  s.moved({ x: 200, y: 300, width: 372, height: 476 })
  expect(s.place().chat).toEqual({ x: 200, y: 275 })
  s.c.close()
  s.c.toggle(ember)
  expect(s.chats[0].getBounds()).toMatchObject({ x: 200, y: 300 })
})

test('a display that goes away takes neither window with it', () => {
  const s = setup()
  s.c.setEnabled(true)
  s.c.drag('start')
  s.setCursor(3300, 500)
  s.c.drag('end')
  s.c.toggle(ember)
  expect(s.tabs[0].getBounds().x).toBe(1440 + 1920 - 46)
  s.setDisplays([main])
  s.c.displaysChanged()
  expect(s.tabs[0].getBounds().x).toBe(1394)
  expect(s.chats[0].getBounds().x).toBe(1394 - 10 - 372)
  s.setDisplays([main, second])
  s.c.displaysChanged()
  expect(s.tabs[0].getBounds().x).toBe(1440 + 1920 - 46)
})

test('switched off, both windows are gone and so are their conversations', () => {
  const s = setup()
  s.c.setEnabled(true)
  s.c.toggle(ember)
  s.c.setEnabled(false)
  expect([s.tabs[0].isDestroyed(), s.chats[0].isDestroyed()]).toEqual([true, true])
  expect(s.c.state().open).toBeNull()
  expect(s.d.chatGone).toHaveBeenCalledTimes(1)
  s.c.setEnabled(true)
  expect(s.tabs).toHaveLength(2)
})

test('opened in Nisso, the chat goes away without giving the focus back', () => {
  const s = setup()
  s.c.setEnabled(true)
  s.c.toggle(ember)
  s.c.openInApp({ kind: 'item', key: 'k' })
  expect(s.chats[0].calls.at(-1)).toBe('hide')
  expect(s.d.leave).not.toHaveBeenCalled()
  expect(s.c.state().open).toBeNull()
  expect(s.d.openInApp).toHaveBeenCalledWith({ kind: 'item', key: 'k' })
})

test('a chat window that crashed is made again at the next click', () => {
  const s = setup()
  s.c.setEnabled(true)
  s.c.toggle(ember)
  s.gone()
  expect(s.c.state().open).toBeNull()
  expect(s.d.chatGone).toHaveBeenCalledTimes(1)
  s.c.toggle(ember)
  expect(s.chats).toHaveLength(2)
})

test('macOS hid the chat (Cmd+H): it counts as closed, and the next click opens it', () => {
  const { c, sent, chats } = setup()
  c.setEnabled(true)
  c.toggle(ember)
  c.chatHidden()
  expect(sent.at(-1)!.open).toBeNull()
  expect(chats[0].calls.at(-1)).toBe('hide') // else it comes back with the tab
  c.toggle(ember)
  expect(chats[0].calls.at(-1)).toBe('showFocused')
  // Hidden for the time the tab is pulled: still open.
  c.drag('start')
  c.chatHidden()
  expect(c.state().open).toEqual(ember)
})
