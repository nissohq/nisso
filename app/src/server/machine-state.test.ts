import { expect, test } from 'vitest'
import type { CronJob } from '../shared/cron'
import { machineState, type MachineStateDeps } from './machine-state'

const deps = (over: Partial<MachineStateDeps> = {}): MachineStateDeps => ({
  items: () => [
    { key: 'a', kind: 'blocked', title: 'A', who: 'anna', at: 1 },
    { key: 'b', kind: 'done', title: 'B', who: 'bela', at: 1 }
  ],
  nameOf: (b) => b.toUpperCase(),
  turns: () => 0,
  bots: async () => [{ name: 'anna', displayName: 'Anna', state: 'idle' }],
  jobs: async () => [],
  ...over
})

test('it tells what waits and the names of those bots only', async () => {
  const s = await machineState(deps())
  expect(s.items.map((i) => i.key)).toEqual(['a'])
  expect(s.names).toEqual({ anna: 'ANNA' })
  expect(s.busy).toBe(false)
})

test('a turn, a task or a job is work; an engine that does not answer is not known', async () => {
  expect((await machineState(deps({ turns: () => 1 }))).busy).toBe(true)
  expect((await machineState(deps({ bots: async () => [{ name: 'a', displayName: 'A', state: 'working' }] }))).busy).toBe(true)
  expect((await machineState(deps({ jobs: async () => [{ id: '1', enabled: true, latest_execution: { status: 'running' } } as unknown as CronJob] }))).busy).toBe(true)
  expect((await machineState(deps({ bots: async () => Promise.reject(new Error('down')) }))).busy).toBeNull()
})
