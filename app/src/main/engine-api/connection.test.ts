// @vitest-environment node
import { describe, it, expect, vi, afterEach } from 'vitest'
import { EventEmitter } from 'node:events'
import { Connection } from './connection'
import { restartDashboard } from '../service'
import type { AuthManager } from './auth'

function mkAuth(state = 'signed-in') {
  const a = new EventEmitter() as EventEmitter & { state: string }
  a.state = state
  return a as unknown as AuthManager & EventEmitter & { state: string }
}
const ok = () => new Response(JSON.stringify({ version: '1.2.3' }), { status: 200 })

afterEach(() => vi.useRealTimers())

describe('Connection', () => {
  it('connection reports down on fetch failure and up with version on 200', async () => {
    const f = vi.fn().mockRejectedValueOnce(new Error('ECONNREFUSED')).mockResolvedValueOnce(ok())
    const c = new Connection('http://x', mkAuth(), f as never)
    await c.check()
    expect(c.state).toEqual({ server: 'down', auth: 'signed-in' })
    await c.check()
    expect(c.state).toEqual({ server: 'up', auth: 'signed-in', version: '1.2.3' })
    expect(f.mock.calls[0][0]).toBe('http://x/api/health')
  })

  it('setFeed adds/removes feed health and emits only on change', async () => {
    const c = new Connection('http://x', mkAuth(), vi.fn(async () => ok()) as never)
    const cb = vi.fn()
    c.on('state', cb)
    c.setFeed('connecting')
    c.setFeed('connecting')
    expect(c.state).toEqual({ server: 'down', auth: 'signed-in', feed: 'connecting' })
    c.setFeed('down')
    expect(cb).toHaveBeenLastCalledWith({ server: 'down', auth: 'signed-in', feed: 'down' })
    c.setFeed(undefined)
    expect(c.state).toEqual({ server: 'down', auth: 'signed-in' })
    expect(cb).toHaveBeenCalledTimes(3)
  })

  it('mirrors auth state and emits state events', async () => {
    const auth = mkAuth()
    const c = new Connection('http://x', auth, vi.fn(async () => ok()) as never)
    const cb = vi.fn()
    c.on('state', cb)
    auth.state = 'signed-out'
    auth.emit('state', 'signed-out')
    expect(c.state.auth).toBe('signed-out')
    expect(cb).toHaveBeenCalledTimes(1)
  })

  it('polls every 10 s when up and every 3 s when down', async () => {
    vi.useFakeTimers()
    const f = vi.fn().mockResolvedValueOnce(ok()).mockResolvedValueOnce(ok()).mockRejectedValue(new Error('x'))
    const c = new Connection('http://x', mkAuth(), f as never)
    c.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(f).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(9_000)
    expect(f).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(f).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(10_000) // 3rd call fails -> down
    expect(f).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(f).toHaveBeenCalledTimes(4)
    c.stop()
  })
})

describe('Connection scheduling', () => {
  it('recheck during an in-flight check keeps a single poll chain; stop leaves no timers', async () => {
    vi.useFakeTimers()
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const f = vi.fn(async () => {
      await gate
      return ok()
    })
    const c = new Connection('http://x', mkAuth(), f as never)
    c.start()
    await vi.advanceTimersByTimeAsync(0)
    void c.recheck() // in flight -> dedups
    release()
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.getTimerCount()).toBe(1)
    f.mockClear()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(f).toHaveBeenCalledTimes(1)
    c.stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('getState awaits the first health check', async () => {
    const f = vi.fn(async () => ok())
    const c = new Connection('http://x', mkAuth(), f as never)
    expect(await c.getState()).toEqual({ server: 'up', auth: 'signed-in', version: '1.2.3' })
    await c.getState()
    expect(f).toHaveBeenCalledTimes(1)
  })
})

describe('restartDashboard', () => {
  it('kickstarts the dashboard launchd service', async () => {
    const exec = vi.fn((_f: string, _a: string[], cb: (e: Error | null) => void) => cb(null))
    await restartDashboard(exec as never)
    expect(exec).toHaveBeenCalledWith(
      'launchctl',
      ['kickstart', '-k', `gui/${process.getuid!()}/ai.hermes.dashboard`],
      expect.any(Function)
    )
  })
  it('rejects when launchctl fails', async () => {
    const exec = vi.fn((_f: string, _a: string[], cb: (e: Error | null) => void) => cb(new Error('boom')))
    await expect(restartDashboard(exec as never)).rejects.toThrow('boom')
  })
})
