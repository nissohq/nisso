import { expect, test, vi } from 'vitest'
import type { MachineState } from '../../shared/machines-inbox'
import { AutoUpdate, NotIdle, type AutoUpdateDeps } from './auto-update'

const state = (busy: boolean | null): MachineState => ({ v: 1, app: '1', busy, items: [], names: {} })

function make(over: Partial<AutoUpdateDeps> = {}) {
  let installed: string | null = 'old'
  let now = 0
  const update = vi.fn(async (idle: () => Promise<boolean>) => {
    if (!(await idle())) throw new NotIdle()
    installed = 'new'
  })
  const d = { pins: () => 'new', installed: () => installed, free: () => true, update, busy: async () => false as boolean | null, tell: vi.fn(), now: () => now, ...over }
  return { a: new AutoUpdate(d), d, pass: (ms: number) => void (now += ms) }
}

test('it waits while a bot works or it is not known, then updates once', async () => {
  const { a, d } = make()
  await a.look('v', state(true))
  await a.look('v', state(null))
  expect(d.update).not.toHaveBeenCalled()
  expect(a.status()).toBe('waiting')
  await a.look('v', state(false))
  await a.look('v', state(false))
  expect(d.update).toHaveBeenCalledTimes(1)
  expect(a.status()).toBe('current')
})

test('a server that does not say whether it works is left to the owner', async () => {
  const { a, d } = make()
  await a.look('v', null)
  expect(a.status()).toBe('manual')
  expect(d.update).not.toHaveBeenCalled()
})

test('nothing is done without pinned parts, or while something else is under way there', async () => {
  const none = make({ pins: () => null })
  await none.a.look('v', state(false))
  expect(none.a.status()).toBe('current')
  const taken = make({ free: () => false })
  await taken.a.look('v', state(false))
  expect(taken.d.update).not.toHaveBeenCalled()
})

test('work that starts while the parts go over puts it off, without a word and without a wait', async () => {
  let busy = true
  const { a, d } = make({ busy: async () => busy })
  await a.look('v', state(false))
  expect(a.status()).toBe('waiting')
  busy = false
  await a.look('v', state(false))
  expect(a.status()).toBe('current')
  expect(d.tell).not.toHaveBeenCalledWith(true)
})

test('failures are tried again ever more rarely, and the third one is told', async () => {
  const update = vi.fn(async () => Promise.reject(new Error('no')))
  const { a, d, pass } = make({ update })
  await a.look('v', state(false))
  await a.look('v', state(false))
  expect(update).toHaveBeenCalledTimes(1)
  expect(a.status()).toBe('failed')
  pass(5 * 60_000)
  await a.look('v', state(false))
  expect(d.tell).not.toHaveBeenCalled()
  pass(30 * 60_000)
  await a.look('v', state(false))
  expect(update).toHaveBeenCalledTimes(3)
  expect(d.tell).toHaveBeenCalledWith(true)
})
