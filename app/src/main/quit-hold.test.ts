// @vitest-environment node
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { holdQuit } from './quit-hold'

/** An app that goes unless one of its listeners holds it, as Electron does. */
class App extends EventEmitter {
  gone = false
  quit(): void {
    let isHeld = false
    this.emit('before-quit', { preventDefault: () => void (isHeld = true) })
    if (!isHeld) this.gone = true
  }
}

describe('holding the quit', () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setImmediate'] }))
  afterEach(() => void vi.useRealTimers())

  it('another quit while it stops does not pass, whoever asks for it', async () => {
    const app = new App()
    const stop = vi.fn(() => new Promise<void>((r) => setTimeout(r, 3000)))
    holdQuit(app, { stop, capMs: 8000 })
    app.quit()
    await vi.advanceTimersByTimeAsync(1000)
    app.quit() // the engine is ready, or a second Cmd+Q
    await vi.advanceTimersByTimeAsync(1900)
    expect(app.gone).toBe(false)
    await vi.advanceTimersByTimeAsync(200)
    expect(app.gone).toBe(true)
    expect(stop).toHaveBeenCalledOnce()
  })

  it('two that hold it: it goes when both are ready', async () => {
    const app = new App()
    holdQuit(app, { stop: () => new Promise<void>((r) => setTimeout(r, 3000)), capMs: 8000 })
    holdQuit(app, { stop: () => new Promise<void>((r) => setTimeout(r, 1000)), capMs: 8000 })
    app.quit()
    await vi.advanceTimersByTimeAsync(2900)
    expect(app.gone).toBe(false)
    await vi.advanceTimersByTimeAsync(200)
    expect(app.gone).toBe(true)
  })

  it('one that never ends holds it until the cap, one that fails no longer than that takes', async () => {
    const app = new App()
    holdQuit(app, { stop: () => new Promise<void>(() => undefined), capMs: 8000 })
    app.quit()
    await vi.advanceTimersByTimeAsync(7900)
    expect(app.gone).toBe(false)
    await vi.advanceTimersByTimeAsync(200)
    expect(app.gone).toBe(true)
    const other = new App()
    holdQuit(other, { stop: async () => { throw new Error('x') }, capMs: 8000 })
    other.quit()
    await vi.advanceTimersByTimeAsync(10)
    expect(other.gone).toBe(true)
  })

  it('with nothing up it goes at once, and is stopped all the same', () => {
    const app = new App()
    const stop = vi.fn(async () => undefined)
    holdQuit(app, { stop, capMs: 8000, isUp: () => false })
    app.quit()
    expect(app.gone).toBe(true)
    expect(stop).toHaveBeenCalledOnce()
  })
})
