// @vitest-environment node
import { EventEmitter } from 'node:events'
import { expect, it, vi } from 'vitest'
import type { ImportState } from '../../shared/importer'
import { watchImportEnd } from './notice'
import { IDLE } from './run'

const result = () => ({ agents: [] })
function setup(first: ImportState) {
  let state = first
  const run = Object.assign(new EventEmitter(), { state: () => state })
  const onEnd = vi.fn()
  const off = watchImportEnd(run, onEnd)
  const push = (s: Partial<ImportState>) => {
    state = { ...IDLE, ...s }
    run.emit('state', state)
  }
  return { run, onEnd, off, push }
}

it('tells once that a run is done', () => {
  const { onEnd, push, off, run } = setup(IDLE)
  const r = result()
  push({ status: 'running', result: null })
  push({ status: 'running', result: r })
  expect(onEnd).not.toHaveBeenCalled()
  push({ status: 'done', result: r })
  push({ status: 'done', result: r })
  expect(onEnd).toHaveBeenCalledTimes(1)
  off()
  expect(run.listenerCount('state')).toBe(0)
})

it('a run that was refused falls back to the old result, which is no news', () => {
  const old = result()
  const { onEnd, push } = setup({ ...IDLE, status: 'done', result: old })
  push({ status: 'running', result: null })
  push({ status: 'done', result: old })
  expect(onEnd).not.toHaveBeenCalled()
  push({ status: 'running', result: null })
  push({ status: 'done', result: result() })
  expect(onEnd).toHaveBeenCalledTimes(1)
})

it('a run that the user stopped is no news, but one that goes on after a restart is', () => {
  const r = result()
  const { onEnd, push } = setup({ ...IDLE, status: 'waiting', waitingFor: 'importer.engineAway', result: r })
  push({ status: 'running', result: r })
  push({ status: 'done', result: r })
  expect(onEnd).toHaveBeenCalledTimes(1)
  const stopped = result()
  push({ status: 'cancelled', result: stopped })
  push({ status: 'running', result: null })
  push({ status: 'done', result: stopped })
  expect(onEnd).toHaveBeenCalledTimes(1)
})
