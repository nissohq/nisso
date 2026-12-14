// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EngineHttp } from '../engine-api/http'
import type { BuiltinLayout } from './paths'
import type { EngineLock } from './lock'
import type { Engine, EngineStatus } from './types'
import { runEngineUpgrade } from './upgrade'
import { createEngineGate, trackEngineInstall } from './readiness'

function fakeEngine(mode: 'builtin' | 'external', status: EngineStatus) {
  let st = status
  const subs = new Set<(s: EngineStatus) => void>()
  return {
    mode,
    status: () => st,
    on: (_e: 'status', cb: (s: EngineStatus) => void) => (subs.add(cb), () => subs.delete(cb)),
    set(s: EngineStatus) {
      st = s
      for (const cb of subs) cb(s)
    }
  }
}

afterEach(() => vi.useRealTimers())

describe('engine readiness gate (coexist check 2026-12-10: pollers and handlers failed for 31 s at start)', () => {
  it('external or a running/degraded built-in engine: no wait', async () => {
    for (const [m, s] of [['external', 'stopped'], ['builtin', 'running'], ['builtin', 'degraded']] as const) {
      await expect(createEngineGate(fakeEngine(m, s))()).resolves.toBeUndefined()
    }
  })

  it('starting: waits until the engine runs', async () => {
    const e = fakeEngine('builtin', 'starting')
    let done = false
    const p = createEngineGate(e)().then(() => (done = true))
    await new Promise((r) => setTimeout(r, 5))
    expect(done).toBe(false)
    e.set('running')
    await p
    expect(done).toBe(true)
  })

  it('missing while the core pack installs: waits through the install and the start', async () => {
    const e = fakeEngine('builtin', 'missing')
    let finish!: () => void
    void trackEngineInstall(new Promise<void>((r) => (finish = r)))
    let done = false
    const p = createEngineGate(e, { pollMs: 1 })().then(() => (done = true))
    await new Promise((r) => setTimeout(r, 5))
    expect(done).toBe(false)
    finish()
    e.set('starting')
    await new Promise((r) => setTimeout(r, 5))
    expect(done).toBe(false)
    e.set('running')
    await p
  })

  it('stopped while a new engine is put in place (backup, snapshot): waits for the start that follows', async () => {
    const e = { ...fakeEngine('builtin', 'stopped'), start: async () => undefined }
    let finish!: () => void
    const upgrade = runEngineUpgrade(e as unknown as Engine, {
      layout: {} as BuiltinLayout,
      lock: {} as EngineLock,
      signal: new AbortController().signal,
      alone: () => new Promise((r) => (finish = () => r(null)))
    })
    let failed = false
    let done = false
    const p = createEngineGate(e, { graceMs: 1, pollMs: 1 })().then(() => (done = true), () => (failed = true))
    await new Promise((r) => setTimeout(r, 20))
    expect(failed).toBe(false)
    e.set('running')
    await p
    expect(done).toBe(true)
    finish()
    await upgrade
  })

  it('stopped or missing with nothing on the way: fails at once with the localized "not running" error', async () => {
    await expect(createEngineGate(fakeEngine('builtin', 'missing'), { graceMs: 0 })()).rejects.toThrow('⟦engine.notRunning⟧')
    await expect(createEngineGate(fakeEngine('builtin', 'stopped'), { graceMs: 0 })()).rejects.toThrow('⟦engine.notRunning⟧')
  })

  it('starting for too long: the localized "still starting" error, not ServerUnreachableError', async () => {
    await expect(createEngineGate(fakeEngine('builtin', 'starting'), { maxWaitMs: 10, pollMs: 1 })()).rejects.toThrow('⟦engine.stillStarting⟧')
  })

  it('EngineHttp waits on the gate before it fetches', async () => {
    const e = fakeEngine('builtin', 'starting')
    const fetchFn = vi.fn(async () => new Response('{"ok":1}', { status: 200 }))
    const auth = { getAccessToken: async () => '' } as never
    const http = new EngineHttp('http://127.0.0.1:1', auth, fetchFn as never, 1000, createEngineGate(e))
    const p = http.get<{ ok: number }>('/api/x')
    await new Promise((r) => setTimeout(r, 5))
    expect(fetchFn).not.toHaveBeenCalled()
    e.set('running')
    await expect(p).resolves.toEqual({ ok: 1 })
  })
})
