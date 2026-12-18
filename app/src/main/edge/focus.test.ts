// @vitest-environment node
import { EventEmitter } from 'node:events'
import { beforeEach, expect, test, vi } from 'vitest'
import { EdgeFocus } from './focus'

beforeEach(() => void vi.useFakeTimers())

function setup(others: { setFocusable: (on: boolean) => void; isDestroyed?: () => boolean }[] = [], more: object = {}) {
  const app = Object.assign(new EventEmitter(), { hide: vi.fn() })
  const showTab = vi.fn()
  const focus = new EdgeFocus({ app, others: () => others.map((w) => ({ isDestroyed: () => false, ...w })), isEdge: (w) => w === 'edge', showTab, windows: () => [], hidden: () => false, overEdge: () => false, ...more })
  return { app, showTab, focus, hide: vi.fn() }
}

test('the app that was in front gets the focus back, and the tab stays', () => {
  const { app, showTab, focus, hide } = setup()
  app.emit('did-become-active')
  app.emit('browser-window-focus', {}, 'edge')
  focus.leave(hide)
  expect(hide).toHaveBeenCalledTimes(1)
  expect(app.hide).toHaveBeenCalledTimes(1)
  expect(showTab).not.toHaveBeenCalled()
  app.emit('did-resign-active')
  expect(showTab).toHaveBeenCalledTimes(1)
  vi.runAllTimers()
  expect(showTab).toHaveBeenCalledTimes(1)
})

test('the tab comes back even when macOS does not tell that another app took over', () => {
  const { app, showTab, focus, hide } = setup()
  app.emit('did-become-active')
  focus.leave(hide)
  vi.runAllTimers()
  expect(showTab).toHaveBeenCalledTimes(1)
})

test('with a Nisso window open behind, that one stays there', () => {
  const main = { setFocusable: vi.fn((_on: boolean) => {}) }
  const { app, focus, hide } = setup([main])
  app.emit('did-become-active')
  app.emit('browser-window-focus', {}, 'edge')
  hide.mockImplementation(() => expect(main.setFocusable.mock.calls).toEqual([[false]]))
  focus.leave(hide)
  expect(hide).toHaveBeenCalledTimes(1)
  expect(app.hide).not.toHaveBeenCalled()
  vi.runAllTimers()
  expect(main.setFocusable.mock.calls).toEqual([[false], [true]])
})

test('opened from Nisso itself, Nisso goes on: nothing but the chat is hidden', () => {
  const main = { setFocusable: vi.fn((_on: boolean) => {}) }
  const { app, focus, hide } = setup([main])
  app.emit('did-become-active')
  app.emit('browser-window-focus', {}, 'main')
  app.emit('browser-window-focus', {}, 'edge')
  focus.leave(hide)
  expect(hide).toHaveBeenCalledTimes(1)
  expect(app.hide).not.toHaveBeenCalled()
  expect(main.setFocusable).not.toHaveBeenCalled()
})

test('another app is in front already: nothing to give back', () => {
  const { app, showTab, focus, hide } = setup()
  app.emit('did-become-active')
  app.emit('did-resign-active')
  showTab.mockClear()
  focus.leave(hide)
  expect(hide).toHaveBeenCalledTimes(1)
  expect(app.hide).not.toHaveBeenCalled()
  expect(showTab).not.toHaveBeenCalled()
})

test('the tab stays when the owner hides Nisso (Cmd+H)', () => {
  const { app, showTab } = setup()
  app.emit('did-become-active')
  app.emit('did-resign-active')
  expect(showTab).toHaveBeenCalledTimes(1)
})

test('a window that closed meanwhile is left alone', () => {
  let dead = false
  const main = { setFocusable: vi.fn((_on: boolean) => { if (dead) throw new Error('Object has been destroyed') }), isDestroyed: () => dead }
  const { app, focus, hide } = setup([main])
  app.emit('did-become-active')
  focus.leave(hide)
  dead = true
  expect(() => vi.runAllTimers()).not.toThrow()
})

/** Nisso with its main window on the screen, and macOS hiding and showing the app as it does. */
function withMain() {
  let hidden = false
  let shown = true
  const main = {
    setFocusable: vi.fn(),
    isDestroyed: () => false,
    isVisible: () => shown && !hidden,
    hide: vi.fn(() => void (shown = false)),
    show: vi.fn(() => void ((shown = true), (hidden = false)))
  }
  const over = { edge: false }
  const t = setup([], { windows: () => [main], hidden: () => hidden, overEdge: () => over.edge })
  t.showTab.mockImplementation(() => void (hidden = false)) // a window shown brings the whole app back
  const hideApp = () => {
    hidden = true
    t.focus.tabHidden()
    t.app.emit('did-resign-active')
    vi.runAllTimers()
  }
  t.app.emit('did-become-active')
  t.app.emit('browser-window-focus', {}, main)
  vi.runAllTimers()
  return { ...t, main, over, hideApp }
}

test('Nisso hidden (Cmd+H): the tab stays, its own window does not come back with it', () => {
  const { showTab, main, hideApp } = withMain()
  hideApp()
  expect(showTab).toHaveBeenCalled()
  expect(main.isVisible()).toBe(false)
})

test('hidden from another app (Hide Others): the same', () => {
  const { app, main, showTab, hideApp } = withMain()
  app.emit('did-resign-active')
  vi.runAllTimers()
  expect(main.isVisible()).toBe(true)
  showTab.mockClear()
  hideApp()
  expect(showTab).toHaveBeenCalled()
  expect(main.isVisible()).toBe(false)
})

test('its window is back when the owner goes to Nisso, not when the tab is clicked', () => {
  const { app, main, over, hideApp } = withMain()
  hideApp()
  over.edge = true
  app.emit('did-become-active')
  expect(main.isVisible()).toBe(false)
  app.emit('did-resign-active')
  vi.runAllTimers()
  over.edge = false
  app.emit('did-become-active')
  expect(main.isVisible()).toBe(true)
})

test('a window the owner had closed stays closed', () => {
  const { app, main, hideApp } = withMain()
  main.hide()
  app.emit('did-resign-active')
  vi.runAllTimers()
  hideApp()
  app.emit('did-become-active')
  expect(main.show).not.toHaveBeenCalled()
})
