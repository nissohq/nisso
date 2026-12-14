// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MenuItemConstructorOptions } from 'electron'
import { createPaneCloseBroker, menuTemplate } from './app-menu'

const flat = (t: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] =>
  t.flatMap((i) => [i, ...(Array.isArray(i.submenu) ? flat(i.submenu) : [])])

describe('menuTemplate', () => {
  it('has app/edit/window roles and a Close item on CmdOrCtrl+W', () => {
    const onClose = vi.fn()
    const items = flat(menuTemplate({ isPackaged: true, onClose }))
    const roles = items.map((i) => i.role).filter(Boolean)
    expect(roles).toEqual(expect.arrayContaining(['appMenu', 'editMenu', 'minimize', 'zoom']))
    expect(roles).not.toContain('close')
    expect(roles).not.toContain('windowMenu') // its default would bring back Close Window on Cmd+W
    const close = items.find((i) => i.label === 'Close')!
    expect(close.accelerator).toBe('CmdOrCtrl+W')
    expect(items.filter((i) => i.accelerator === 'CmdOrCtrl+W')).toHaveLength(1)
    ;(close.click as () => void)()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('reload and devtools only when not packaged', () => {
    const roles = (p: boolean) => flat(menuTemplate({ isPackaged: p, onClose: () => {} })).map((i) => i.role)
    expect(roles(false)).toEqual(expect.arrayContaining(['reload', 'toggleDevTools']))
    expect(roles(true)).not.toContain('reload')
    expect(roles(true)).not.toContain('toggleDevTools')
  })
})

describe('pane close broker', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  const target = () => {
    const ids: number[] = []
    return { ids, send: vi.fn((id: number) => void ids.push(id)), hide: vi.fn() }
  }

  it('handled -> no hide', () => {
    const b = createPaneCloseBroker()
    const t = target()
    b.request(t)
    b.result(t.ids[0], true)
    vi.advanceTimersByTime(1000)
    expect(t.hide).not.toHaveBeenCalled()
  })

  it('not handled -> hide at once', () => {
    const b = createPaneCloseBroker()
    const t = target()
    b.request(t)
    b.result(t.ids[0], false)
    expect(t.hide).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1000)
    expect(t.hide).toHaveBeenCalledTimes(1)
  })

  it('no answer within 300 ms -> hide; a late answer is ignored', () => {
    const b = createPaneCloseBroker()
    const t = target()
    b.request(t)
    vi.advanceTimersByTime(299)
    expect(t.hide).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(t.hide).toHaveBeenCalledTimes(1)
    b.result(t.ids[0], true)
    expect(t.hide).toHaveBeenCalledTimes(1)
  })

  it('send failure hides; unknown ids are ignored', () => {
    const b = createPaneCloseBroker()
    const t = { send: vi.fn(() => { throw new Error('gone') }), hide: vi.fn() }
    b.request(t)
    expect(t.hide).toHaveBeenCalledTimes(1)
    b.result(999, false)
    b.result('x', false)
    expect(t.hide).toHaveBeenCalledTimes(1)
  })
})
