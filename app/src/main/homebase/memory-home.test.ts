// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { writeMemoryHome } from '../../core/memhome/state'
import type { MemoryEnd } from '../../core/memhome/end'
import type { MemoryHomeStatus } from '../../shared/homebase'
import { memoryHomeService } from './memory-home'

const gone = () => Promise.reject(new Error('ssh: no route'))
const deadEnd = new Proxy({}, { get: () => gone }) as MemoryEnd

let ud: string
let states: (MemoryHomeStatus | null)[]
const service = (over: { hindsight?: boolean; target?: boolean; up?: boolean; prepare?: () => Promise<void> } = {}) =>
  memoryHomeService({
    userData: ud,
    engine: { status: () => 'running', memoryHome: { status: () => ({ waiting: 3 }), ports: async () => ({}), follow: async () => undefined } } as never,
    hindsight: () => over.hindsight ?? true,
    ssh: {} as never,
    target: () => (over.target === false ? null : ({ host: 'vps' } as never)),
    onChange: (s) => states.push(s),
    prepare: over.prepare,
    ends: { mac: deadEnd, vps: deadEnd },
    tunnel: { up: () => over.up ?? false, ready: gone, stop: vi.fn() } as never
  })

beforeEach(() => {
  ud = fs.mkdtempSync(join(os.tmpdir(), 'nisso-memhome-'))
  states = []
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
  fs.rmSync(ud, { recursive: true, force: true })
})

describe('the memory of two machines, on the Mac', () => {
  it('says nothing without Hindsight or without a VPS', () => {
    expect(service({ hindsight: false }).status()).toBeNull()
    expect(service({ target: false }).status()).toBeNull()
  })

  it('shows where the memory lives and what waits', () => {
    writeMemoryHome(ud, { version: 1, epoch: 2, self: 'mac', home: 'vps', copying: false, hold: false })
    expect(service({ up: true }).status()).toEqual({ home: 'vps', held: false, connected: true, step: null, waiting: 3, behindBytes: 0, error: null })
  })

  it('a failure is kept for the settings, and the step does not stay on the screen', async () => {
    const s = service()
    await expect(s.connect('mac')).rejects.toThrow()
    expect(states.at(-1)).toMatchObject({ home: null, step: null, error: { code: 'memhome.failed' } })
  })

  it('"Copy to the VPS" first puts the memory\'s program there', async () => {
    const prepare = vi.fn(async () => undefined)
    await expect(service({ prepare }).look()).rejects.toThrow()
    expect(prepare).toHaveBeenCalledTimes(1)
  })

  it('a VPS that cannot be reached is tried again by itself, and not after the stop', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    writeMemoryHome(ud, { version: 1, epoch: 1, self: 'mac', home: 'mac', copying: false, hold: false })
    const s = service()
    await vi.advanceTimersByTimeAsync(20_000)
    const n = states.length
    expect(n).toBeGreaterThan(0)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(states.length).toBeGreaterThan(n)
    s.stop()
    const m = states.length
    await vi.advanceTimersByTimeAsync(600_000)
    expect(states.length).toBe(m)
  })
})
