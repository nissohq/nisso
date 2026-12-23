import { afterEach, expect, test, vi } from 'vitest'
import type { InboxItem } from '../../shared/inbox'
import type { MachineState } from '../../shared/machines-inbox'
import { createOtherNews } from '../inbox/other-news'
import { LOOK_MS, OtherMachines } from './other-machines'

const item = (key: string): InboxItem => ({ key, kind: 'blocked', title: key, who: 'anna', at: 1 })
const state = (...keys: string[]): MachineState => ({ v: 1, app: '1', busy: false, items: keys.map(item), names: {} })
afterEach(() => void vi.useRealTimers())

test('what it said last stays while it does not answer, and goes with the machine', async () => {
  let vps: { id: string } | null = { id: 'v' }
  const ask = vi.fn(async (): Promise<MachineState | null> => state('a'))
  const m = new OtherMachines({ vps: () => vps, ask })
  const changed = vi.fn()
  m.on('changed', changed)
  await m.look()
  await m.look()
  expect(changed).toHaveBeenCalledTimes(1)
  ask.mockRejectedValueOnce(new Error('down'))
  await m.look()
  expect(m.list()[0].items).toHaveLength(1)
  vps = null
  await m.look()
  expect(m.list()).toEqual([])
})

test('an older server gives no list, but a look', async () => {
  const m = new OtherMachines({ vps: () => ({ id: 'v' }), ask: async () => null })
  const look = vi.fn()
  m.on('look', look)
  await m.look()
  expect(m.list()).toEqual([])
  expect(look).toHaveBeenCalledWith(expect.objectContaining({ id: 'v', state: null }))
})

test('it asks again by itself until it is stopped', async () => {
  vi.useFakeTimers()
  const ask = vi.fn(async () => state())
  const m = new OtherMachines({ vps: () => ({ id: 'v' }), ask })
  m.start()
  await vi.advanceTimersByTimeAsync(LOOK_MS * 2)
  expect(ask).toHaveBeenCalledTimes(3)
  m.stop()
  await vi.advanceTimersByTimeAsync(LOOK_MS * 3)
  expect(ask).toHaveBeenCalledTimes(3)
})

test('news: nothing at the first look, then each new item once, and again when it comes back', () => {
  let stored: unknown = {}
  const file = { read: () => stored, write: (v: unknown) => void (stored = v) } as never
  expect(createOtherNews(file)('v', [item('a')])).toEqual([])
  const news = createOtherNews(file)
  expect(news('v', [item('a'), item('b')]).map((i) => i.key)).toEqual(['b'])
  expect(news('v', [item('a'), item('b')])).toEqual([])
  expect(news('v', [item('a')])).toEqual([])
  expect(news('v', [item('a'), item('b')]).map((i) => i.key)).toEqual(['b'])
})
