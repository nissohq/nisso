// @vitest-environment node
import { EventEmitter } from 'node:events'
import { beforeEach, expect, it, vi } from 'vitest'
import { decodeError } from '../../shared/i18n/errors'
import type { ImportState } from '../../shared/importer'
import { isolateHome, tempUserData } from '../engine/fixtures'
import type { EngineLock } from '../engine/lock'
import { builtinLayout } from '../engine/paths'
import type { Engine } from '../engine/types'
import { runEngineUpgrade, type Alone } from '../engine/upgrade'
import { ImportGate } from './gate'

let status: ImportState['status']
let free: ReturnType<typeof vi.fn<() => void>>
let gate: ImportGate
const code = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => decodeError(e)?.code)
const tick = () => new Promise((r) => setTimeout(r, 20))
beforeEach(() => {
  isolateHome()
  status = 'idle'
  free = vi.fn()
  gate = new ImportGate({ status: () => status, onFree: free, pollMs: 5 })
})

it('an engine update waits while busy()', async () => {
  const layout = builtinLayout(tempUserData())
  const calls: string[] = []
  const engine = Object.assign(new EventEmitter(), { mode: 'builtin', status: () => 'stopped', start: async () => void calls.push('start'), stop: async () => void calls.push('stop') }) as unknown as Engine
  const alone = vi.fn((fn: () => Promise<unknown>, signal?: AbortSignal) => gate.update(fn, signal))
  status = 'running'
  const done = runEngineUpgrade(engine, { layout, lock: { schema: 1, packs: {} } as unknown as EngineLock, signal: new AbortController().signal, manual: true, alone: alone as Alone })
  await tick()
  expect(alone).toHaveBeenCalledTimes(1)
  expect([calls, gate.isUpdating]).toEqual([[], false])
  status = 'waiting' // it may wait for this very update
  await done
  expect(calls).toEqual(['start'])
  expect(free).toHaveBeenCalled()
})

it('says that an update is on until its end, also a failed one', async () => {
  let fail: (e: Error) => void = () => {}
  const update = gate.update(() => new Promise((_resolve, reject) => (fail = reject)))
  await tick()
  expect(gate.isUpdating).toBe(true)
  expect(free).not.toHaveBeenCalled()
  fail(new Error('disk'))
  await expect(update).rejects.toThrow('disk')
  expect(gate.isUpdating).toBe(false)
  expect(free).toHaveBeenCalledTimes(1)
})

it('two updates that wait for the import go one after the other, also when the first one fails', async () => {
  status = 'running'
  const seen: string[] = []
  const update = (name: string) =>
    gate.update(async () => {
      seen.push(`${name} begins`)
      await tick()
      seen.push(`${name} ends`)
      if (name === 'a') throw new Error('disk')
    })
  const both = Promise.allSettled([update('a'), update('b')])
  await tick()
  status = 'done'
  expect((await both).map((r) => r.status)).toEqual(['rejected', 'fulfilled'])
  expect(seen).toEqual(['a begins', 'a ends', 'b begins', 'b ends'])
})

it('a quit ends the wait for the import, and nothing is updated', async () => {
  status = 'running'
  const quit = new AbortController()
  const fn = vi.fn(async () => 1)
  const update = gate.update(fn, quit.signal)
  quit.abort()
  expect(await update).toBeNull()
  expect(fn).not.toHaveBeenCalled()
})

it('the home does not move while an import runs or waits', async () => {
  const move = vi.fn(async () => 'moved')
  for (const s of ['running', 'waiting'] as const) {
    status = s
    expect(await code(gate.move(move))).toBe('homebase.importRunning')
  }
  expect(move).not.toHaveBeenCalled()
  for (const s of ['idle', 'done', 'cancelled'] as const) {
    status = s
    expect(await gate.move(move)).toBe('moved')
  }
})

it('a move is on from its first step to its end', async () => {
  let end: () => void = () => {}
  const move = gate.move(() => new Promise<void>((resolve) => (end = resolve)))
  expect(gate.isMoving).toBe(true)
  end()
  await move
  expect(gate.isMoving).toBe(false)
  await gate.move(() => Promise.reject(new Error('x'))).catch(() => undefined)
  expect(gate.isMoving).toBe(false)
})
