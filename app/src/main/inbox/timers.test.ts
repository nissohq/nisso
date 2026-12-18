// @vitest-environment node
import { describe, it, expect, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { InboxItem } from '../../shared/inbox'
import { InboxStore } from './store'
import { InboxTimers } from './timers'
import { StateFile } from '../state-file'

const H = 3600
const T0 = 1_000_000
const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }) })

function setup(clock = { t: T0 }) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'timers-'))
  dirs.push(d)
  const file = path.join(d, 'state.json')
  const store = new InboxStore(new StateFile(file), () => clock.t)
  const notified: { title: string; body: string; key: string | null }[] = []
  const timers = new InboxTimers(store, (n) => notified.push(...n), () => clock.t)
  return { clock, file, store, timers, notified }
}
const question = (key = 'kanban:main:t1'): InboxItem => ({ key, kind: 'blocked', title: 'Question', who: 'bot', board: 'main', taskId: 't1', at: T0, blockKind: 'needs_input' })
const put = (s: InboxStore, i: InboxItem) => s.upsertExternal(i)

describe('InboxTimers', () => {
  it('reminds once after 24h', async () => {
    const { clock, store, timers, notified } = setup()
    put(store, question())
    clock.t = T0 + 23 * H
    await timers.tick()
    expect(notified).toEqual([])
    clock.t = T0 + 24 * H
    await timers.tick()
    await timers.tick()
    expect(notified).toEqual([{ title: 'Still waiting for your answer', body: 'Question', key: 'kanban:main:t1' }])
    expect(store.items()[0].remindedAt).toBe(T0 + 24 * H)
  })

  it('a failed cron job is reminded once and stays', async () => {
    const { clock, store, timers, notified } = setup()
    put(store, { key: 'cron:j:r1', kind: 'failed', title: 'Daily', who: 'cron', jobId: 'j', runId: 'r1', at: T0 })
    clock.t = T0 + 24 * H
    await timers.tick()
    expect(notified).toHaveLength(1)
    clock.t = T0 + 200 * H
    await timers.tick()
    expect(notified).toHaveLength(1)
    expect(store.items()).toHaveLength(1)
    expect(store.items()[0].closed).toBeUndefined()
  })

  it('does not remind a snoozed item', async () => {
    const { clock, store, timers, notified } = setup()
    put(store, question())
    store.snooze('kanban:main:t1', T0 + 100 * H)
    clock.t = T0 + 30 * H
    await timers.tick()
    expect(notified).toEqual([])
  })

  it('what waits for the owner is open after 30 days, with one reminder', async () => {
    const { clock, file, store, timers, notified } = setup()
    const ask = (key: string, taskId?: string): InboxItem => ({ key, kind: 'ask', title: 'Q?', who: 'nim', at: T0, ask: { askId: key, question: 'Q?', expectsAnswer: true, profile: 'nim', ...(taskId ? { taskId, board: 'main' } : {}) } })
    const waiting = [question(), ask('ask:nim:nim'), ask('ask:nim:t2', 't2')]
    for (const i of waiting) put(store, i)
    const keys = waiting.map((i) => i.key).sort()
    for (let h = 1; h <= 30 * 24; h++) {
      clock.t = T0 + h * H
      await timers.tick()
      if (h === 23) expect(notified).toEqual([])
    }
    expect(notified.map((n) => n.title)).toEqual(Array(3).fill('Still waiting for your answer'))
    expect(notified.map((n) => n.key).sort()).toEqual(keys)
    // Also after a restart, which prunes what is stored.
    const again = new InboxStore(new StateFile(file), () => clock.t)
    put(again, { key: 'cron:j:r', kind: 'cron', title: 'x', who: 'cron', at: clock.t })
    expect(again.items().filter((i) => i.kind !== 'cron' && !i.closed).map((i) => i.key).sort()).toEqual(keys)
  })

  it('snooze expiry notifies and returns the item', async () => {
    const { clock, store, timers, notified } = setup()
    put(store, question())
    store.snooze('kanban:main:t1', T0 + H)
    clock.t = T0 + H - 1
    await timers.tick()
    expect(notified).toEqual([])
    clock.t = T0 + H
    await timers.tick()
    expect(notified).toEqual([{ title: 'Stuck', body: 'Question', key: 'kanban:main:t1' }])
    expect(store.items()[0].snoozedUntil).toBeUndefined()
  })

  it('does not expire an activity snooze', async () => {
    const { clock, store, timers } = setup()
    put(store, question())
    store.snooze('kanban:main:t1', 'activity')
    clock.t = T0 + 500 * H
    await timers.tick()
    expect(store.items()[0].snoozedUntil).toBe('activity')
  })

  it('restart: a reminded item persisted in state is not reminded again', async () => {
    const a = setup()
    put(a.store, question())
    a.clock.t = T0 + 25 * H
    await a.timers.tick()
    expect(a.notified).toHaveLength(1)
    const store2 = new InboxStore(new StateFile(a.file), () => a.clock.t)
    const notified2: unknown[] = []
    const t2 = new InboxTimers(store2, (n) => notified2.push(...n), () => a.clock.t)
    await t2.tick()
    expect(notified2).toEqual([])
  })

  it('5 items crossing 24h in one tick give one summary notification', async () => {
    const { clock, store, timers, notified } = setup()
    for (let n = 0; n < 5; n++) put(store, question(`kanban:main:t${n}`))
    clock.t = T0 + 24 * H
    await timers.tick()
    expect(notified).toEqual([{ title: 'Needs you', body: '5 items still waiting for your answer', key: null }])
  })

  it('5 snooze-ends in one tick give one summary', async () => {
    const { clock, store, timers, notified } = setup()
    for (let n = 0; n < 5; n++) {
      put(store, question(`kanban:main:t${n}`))
      store.snooze(`kanban:main:t${n}`, T0 + H)
    }
    clock.t = T0 + H
    await timers.tick()
    expect(notified).toEqual([{ title: 'Needs you', body: '5 snoozed items are back', key: null }])
  })

  it('a snooze end counts as the reminder: no second notification', async () => {
    const { clock, store, timers, notified } = setup()
    put(store, question())
    clock.t = T0 + 24 * H
    await timers.tick() // reminded at 24h
    store.snooze('kanban:main:t1', T0 + 80 * H)
    clock.t = T0 + 80 * H
    await timers.tick()
    expect(notified.map((n) => n.title)).toEqual(['Still waiting for your answer', 'Stuck'])
    clock.t = T0 + 200 * H
    await timers.tick()
    expect(notified).toHaveLength(2)
    expect(store.items()[0].closed).toBeUndefined()
  })

  it('a never-reminded item snoozed past 24h gets exactly one notification', async () => {
    const { clock, store, timers, notified } = setup()
    put(store, question())
    store.snooze('kanban:main:t1', T0 + 30 * H)
    clock.t = T0 + 30 * H
    await timers.tick()
    clock.t = T0 + 31 * H
    await timers.tick()
    expect(notified).toHaveLength(1)
  })
})

describe('InboxTimers release', () => {
  it('runs first in each tick, and a failure does not stop the rest', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { clock, store, notified } = setup()
    put(store, question())
    clock.t = T0 + 24 * H
    const seen: number[] = []
    const release = vi.fn(async () => {
      seen.push(notified.length)
      throw new Error('boom')
    })
    const timers = new InboxTimers(store, (n) => notified.push(...n), () => clock.t, release)
    await timers.tick()
    await timers.tick()
    expect(seen).toEqual([0, 1])
    expect(notified).toHaveLength(1)
    err.mockRestore()
  })
})
