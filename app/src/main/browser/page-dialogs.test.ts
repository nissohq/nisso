import { EventEmitter } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DIALOG_WAIT_MS, watchPageDialogs } from './page-dialogs'

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

function setup(owner = false) {
  const c = new EventEmitter() as any
  c.mainFrame = {}
  const electrons = vi.fn()
  c.on('-run-dialog', electrons)
  let ok: (v: boolean) => void = () => undefined
  let signal: AbortSignal | null = null
  const ask = vi.fn((_i: unknown, s: AbortSignal) => ((signal = s), new Promise<boolean>((r) => (ok = r))))
  const d = watchPageDialogs(c, { forOwner: () => owner, ask })
  const run = (dialogType: string, frame: unknown = c.mainFrame) => {
    const reply = vi.fn()
    c.emit('-run-dialog', { frame, dialogType }, reply)
    return reply
  }
  return { c, d, run, ask, electrons, say: (v: boolean) => ok(v), signal: () => signal }
}
const away = { isMainFrame: true, isSameDocument: false }

describe('watchPageDialogs', () => {
  it('waits for the bot, never shows Electron’s own box', () => {
    const { d, run, electrons, ask } = setup()
    const reply = run('confirm')
    expect(reply).not.toHaveBeenCalled()
    expect(d.answer(true)).toBe(true)
    expect(reply).toHaveBeenCalledExactlyOnceWith(true, '')
    expect(d.answer(true)).toBe(false)
    expect(electrons).not.toHaveBeenCalled()
    expect(ask).not.toHaveBeenCalled()
  })

  it('nobody answers: an alert is closed, a question is refused', () => {
    const { run } = setup()
    const a = run('alert')
    vi.advanceTimersByTime(DIALOG_WAIT_MS)
    expect(a).toHaveBeenCalledExactlyOnceWith(true, '')
    const q = run('confirm')
    vi.advanceTimersByTime(DIALOG_WAIT_MS)
    expect(q).toHaveBeenCalledExactlyOnceWith(false, '')
  })

  it('closes before the page is left; one that opens while it is being left closes at once', () => {
    const { c, run } = setup()
    const a = run('alert')
    c.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true })
    expect(a).not.toHaveBeenCalled()
    c.emit('did-start-navigation', away)
    expect(a).toHaveBeenCalledOnce()
    expect(run('confirm')).toHaveBeenCalledWith(false, '')
    c.emit('did-navigate')
    expect(run('confirm')).not.toHaveBeenCalled()
  })

  it('a frame inside the page is answered at once', () => {
    expect(setup().run('alert', {})).toHaveBeenCalledWith(true, '')
  })

  it('the page’s process ended under it: lost, never answered', () => {
    const { c, d, run } = setup()
    const a = run('alert')
    c.emit('render-process-gone')
    vi.advanceTimersByTime(DIALOG_WAIT_MS)
    d.settle()
    expect(a).not.toHaveBeenCalled()
    expect(d.lost()).toBe(true)
    const other = setup()
    other.c.emit('render-process-gone')
    expect(other.d.lost()).toBe(false)
  })

  it('on the owner’s page the owner is asked, and the box goes when the page is left', async () => {
    const x = setup(true)
    const a = x.run('confirm')
    vi.advanceTimersByTime(DIALOG_WAIT_MS * 3)
    expect(a).not.toHaveBeenCalled()
    x.say(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(a).toHaveBeenCalledExactlyOnceWith(true, '')
    const b = x.run('confirm')
    x.c.emit('did-start-navigation', away)
    expect(x.signal()!.aborted).toBe(true)
    x.say(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(b).toHaveBeenCalledExactlyOnceWith(false, '')
  })

  const framework = path.resolve('node_modules/electron/dist/Electron.app/Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework')
  it.skipIf(!existsSync(framework))('this Electron still asks through -run-dialog', () => {
    const f = readFileSync(framework)
    expect(f.includes('-run-dialog')).toBe(true)
  })
})
