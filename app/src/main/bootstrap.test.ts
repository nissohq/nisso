// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'
import { bootstrap } from './bootstrap'

const mk = (over = {}) => ({
  createServices: vi.fn(async () => ({})),
  registerIpc: vi.fn(),
  start: vi.fn(),
  registerFallbackIpc: vi.fn(),
  createWindow: vi.fn(),
  ...over
})

describe('bootstrap', () => {
  it('creates the window on the happy path without fallback', async () => {
    const d = mk()
    await bootstrap(d)
    expect(d.registerFallbackIpc).not.toHaveBeenCalled()
    expect(d.createWindow).toHaveBeenCalledTimes(1)
  })
  it('start() throwing after registerIpc -> fallback and window', async () => {
    const d = mk({ start: vi.fn(() => { throw new Error('x') }) })
    await bootstrap(d)
    expect(d.registerIpc).toHaveBeenCalled()
    expect(d.registerFallbackIpc).toHaveBeenCalledTimes(1)
    expect(d.createWindow).toHaveBeenCalledTimes(1)
  })
  it('window is created even if the fallback itself throws', async () => {
    const d = mk({
      createServices: vi.fn(async () => { throw new Error('a') }),
      registerFallbackIpc: vi.fn(() => { throw new Error('b') })
    })
    await bootstrap(d)
    expect(d.createWindow).toHaveBeenCalledTimes(1)
  })
})
