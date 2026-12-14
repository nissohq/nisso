// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { isSmoke, runSmoke, SMOKE_TIMEOUT_MS } from './smoke'

function fakeWindow(load: () => Promise<void> = async () => {}) {
  const handlers: Record<string, () => void> = {}
  const win = {
    loadFile: vi.fn(load),
    webContents: { once: vi.fn((ev: 'did-finish-load' | 'did-fail-load', cb: () => void) => void (handlers[ev] = cb)) }
  }
  return { win, fire: (ev: string) => handlers[ev]?.() }
}

afterEach(() => vi.useRealTimers())

describe('smoke start', () => {
  it('isSmoke only for the exact flag', () => {
    expect(isSmoke(['/App', '--smoke'])).toBe(true)
    expect(isSmoke(['/App'])).toBe(false)
    expect(isSmoke(['/App', '--smoke=1'])).toBe(false)
    expect(isSmoke(['/App', '--smokes'])).toBe(false)
    expect(isSmoke(['/App', 'nisso://apps/--smoke'])).toBe(false)
  })

  it('exits 0 after load', () => {
    vi.useFakeTimers()
    const { win, fire } = fakeWindow()
    const exit = vi.fn()
    runSmoke({ createWindow: () => win, rendererFile: '/r/index.html', exit })
    expect(win.loadFile).toHaveBeenCalledWith('/r/index.html')
    expect(exit).not.toHaveBeenCalled()
    fire('did-finish-load')
    expect(exit).toHaveBeenCalledWith(0)
    vi.advanceTimersByTime(SMOKE_TIMEOUT_MS)
    expect(exit).toHaveBeenCalledTimes(1)
  })

  it('exits 1 on fail-load', () => {
    const { win, fire } = fakeWindow()
    const exit = vi.fn()
    runSmoke({ createWindow: () => win, rendererFile: '/r/index.html', exit, timeoutMs: 50 })
    fire('did-fail-load')
    fire('did-finish-load')
    expect(exit).toHaveBeenCalledTimes(1)
    expect(exit).toHaveBeenCalledWith(1)
  })

  it('exits 1 when loadFile rejects', async () => {
    const { win } = fakeWindow(async () => { throw new Error('ERR_FILE_NOT_FOUND') })
    const exit = vi.fn()
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    runSmoke({ createWindow: () => win, rendererFile: '/r/index.html', exit, timeoutMs: 50 })
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1))
    err.mockRestore()
  })

  it('exits 1 after the timeout', () => {
    vi.useFakeTimers()
    const { win } = fakeWindow(() => new Promise(() => {}))
    const exit = vi.fn()
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    runSmoke({ createWindow: () => win, rendererFile: '/r/index.html', exit })
    vi.advanceTimersByTime(SMOKE_TIMEOUT_MS - 1)
    expect(exit).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(exit).toHaveBeenCalledWith(1)
    expect(SMOKE_TIMEOUT_MS).toBe(30_000)
    err.mockRestore()
  })
})
