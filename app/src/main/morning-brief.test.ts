// @vitest-environment node
import { expect, test, vi } from 'vitest'
import type { InboxItem } from '../shared/inbox'
import { MorningBrief } from './morning-brief'

const at = (h: number, m = 0, d = 8) => new Date(2026, 11, d, h, m).getTime() / 1000
const todo = (n: number): InboxItem => ({ key: `k${n}`, kind: 'approval', title: 't', who: 'x', at: at(7) })

function setup(time = '08:00', items: InboxItem[] = [todo(1), todo(2)], notified = new Set<string>()) {
  let now = at(7, 59)
  const st = { ready: true, failing: 0 as number | null }
  const notify = vi.fn()
  const mk = () =>
    new MorningBrief({
      items: () => items, briefTime: () => time, wasNotified: (k) => notified.has(k), markNotified: (k) => void notified.add(k), notify,
      ready: () => st.ready, failingJobs: async () => st.failing, now: () => now
    })
  return { mk, notify, notified, items, st, set: (t: number) => void (now = t) }
}

test('fires once at 8:00', async () => {
  const { mk, notify, set } = setup()
  const b = mk()
  await b.tick()
  expect(notify).not.toHaveBeenCalled()
  set(at(8))
  await b.tick()
  set(at(8, 5))
  await b.tick()
  expect(notify).toHaveBeenCalledTimes(1)
  expect(notify).toHaveBeenCalledWith([{ title: "Today's summary", body: '2 waiting for you', key: null }])
})

test('woken at 9:30 fires at 9:30', async () => {
  const { mk, notify, set } = setup()
  set(at(9, 30))
  await mk().tick()
  expect(notify).toHaveBeenCalledTimes(1)
})

test('woken at 13:00 does not fire', async () => {
  const { mk, notify, set } = setup()
  set(at(13))
  await mk().tick()
  expect(notify).not.toHaveBeenCalled()
})

test('restart after firing does not fire again', async () => {
  const { mk, notify, set } = setup()
  set(at(8))
  await mk().tick()
  set(at(8, 5))
  await mk().tick()
  expect(notify).toHaveBeenCalledTimes(1)
})

test('marks the day even when there is nothing to say', async () => {
  const { mk, notify, notified, items, set } = setup('08:00', [])
  set(at(8))
  const b = mk()
  await b.tick()
  expect(notify).not.toHaveBeenCalled()
  expect(notified.has('brief:2026-12-08')).toBe(true)
  items.push(todo(1))
  set(at(8, 30))
  await b.tick()
  expect(notify).not.toHaveBeenCalled()
})

test("off when briefTime is ''", async () => {
  const { mk, notify, notified, set } = setup('')
  set(at(8, 10))
  await mk().tick()
  expect(notify).not.toHaveBeenCalled()
  expect(notified.size).toBe(0)
})

test('custom time 07:15 honoured', async () => {
  const { mk, notify, set } = setup('07:15')
  set(at(7, 14))
  const b = mk()
  await b.tick()
  expect(notify).not.toHaveBeenCalled()
  set(at(7, 15))
  await b.tick()
  expect(notify).toHaveBeenCalledTimes(1)
})

test('not ready at 9:30 does not mark the day; ready at 9:32 fires with the fresh items', async () => {
  const { mk, notify, notified, items, st, set } = setup('08:00', [])
  st.ready = false
  set(at(9, 30))
  const b = mk()
  await b.tick()
  expect(notified.size).toBe(0)
  expect(notify).not.toHaveBeenCalled()
  items.push(todo(1), todo(2), todo(3)) // the feed caught up
  st.ready = true
  set(at(9, 32))
  await b.tick()
  expect(notify).toHaveBeenCalledWith([{ title: "Today's summary", body: '3 waiting for you', key: null }])
})

test('start() with an empty, not yet synced store does not mark the day', async () => {
  const { mk, notified, st, set } = setup('08:00', [])
  st.ready = false
  set(at(8, 30))
  const b = mk()
  b.start()
  await Promise.resolve()
  b.stop()
  expect(notified.size).toBe(0)
})

test('unknown failing routines (cron fetch failed) do not decide the day', async () => {
  const { mk, notify, notified, st, set } = setup()
  st.failing = null
  set(at(8))
  const b = mk()
  await b.tick()
  expect(notified.size).toBe(0)
  st.failing = 1
  await b.tick()
  expect(notify).toHaveBeenCalledWith([{ title: "Today's summary", body: '2 waiting for you, 1 routines failing', key: null }])
})
