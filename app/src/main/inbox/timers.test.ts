// @vitest-environment node
import { describe, it, expect, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { InboxItem } from '../../shared/inbox'
import { InboxStore } from './store'
import { InboxActions } from './actions'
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
  const actions = { closeWithoutAnswer: vi.fn(async (i: InboxItem, reason: 'no-answer' | 'expired') => { store.close(i.key, reason); return true }) }
  const timers = new InboxTimers(store, actions, (n) => notified.push(...n), () => clock.t)
  return { clock, file, store, actions, timers, notified }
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

  it('a failed cron job is reminded once but never auto-closed', async () => {
    const { clock, store, timers, notified, actions } = setup()
    put(store, { key: 'cron:j:r1', kind: 'failed', title: 'Daily', who: 'cron', jobId: 'j', runId: 'r1', at: T0 })
    clock.t = T0 + 24 * H
    await timers.tick()
    expect(notified).toHaveLength(1)
    clock.t = T0 + 200 * H
    await timers.tick()
    expect(actions.closeWithoutAnswer).not.toHaveBeenCalled()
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

  it('auto-closes a question at max(72h, reminder+48h)', async () => {
    const { clock, store, timers, notified, actions } = setup()
    put(store, question())
    clock.t = T0 + 71 * H
    await timers.tick() // reminded at 71h -> close not before 119h
    clock.t = T0 + 72 * H
    await timers.tick()
    expect(actions.closeWithoutAnswer).not.toHaveBeenCalled()
    clock.t = T0 + 119 * H - 1
    await timers.tick()
    expect(actions.closeWithoutAnswer).not.toHaveBeenCalled()
    clock.t = T0 + 119 * H
    await timers.tick()
    expect(actions.closeWithoutAnswer).toHaveBeenCalledWith(expect.objectContaining({ key: 'kanban:main:t1' }), 'expired')
    expect(notified.at(-1)).toEqual({ title: 'Closed: no answer for 3 days', body: 'Question', key: 'kanban:main:t1' })
  })

  it('does not announce an auto-close when the task is gone', async () => {
    const { clock, store, timers, actions, notified } = setup()
    put(store, question())
    actions.closeWithoutAnswer.mockImplementationOnce(async (i: InboxItem) => { store.resolve(i.key); return false })
    clock.t = T0 + 119 * H
    await timers.tick()
    expect(notified.some((n) => n.title.startsWith('Closed: no answer'))).toBe(false)
  })

  it('auto-closes at 72h when reminded at 24h', async () => {
    const { clock, store, timers, actions } = setup()
    put(store, question())
    clock.t = T0 + 24 * H
    await timers.tick()
    clock.t = T0 + 72 * H
    await timers.tick()
    expect(actions.closeWithoutAnswer).toHaveBeenCalledTimes(1)
  })

  it('an expired ask reaches AskService.closeAsk with expired', async () => {
    const { clock, store, notified } = setup()
    const onAskClose = vi.fn(async () => {})
    const real = new InboxActions({ send: vi.fn() } as never, store as never)
    real.onAskClose = onAskClose
    const timers = new InboxTimers(store, real, (n) => notified.push(...n), () => clock.t)
    const ask: InboxItem = { key: 'ask:nim:t9', kind: 'ask', title: 'Q?', who: 'nim', at: T0, ask: { askId: 'a1', question: 'Q?', expectsAnswer: true, profile: 'nim' } }
    put(store, ask)
    clock.t = T0 + 24 * H
    await timers.tick()
    clock.t = T0 + 73 * H
    await timers.tick()
    expect(onAskClose).toHaveBeenCalledWith(expect.objectContaining({ key: 'ask:nim:t9' }), 'expired')
    expect(store.items().find((i) => i.key === 'ask:nim:t9')?.closed?.reason).toBe('expired')
  })

  it('never auto-closes a review, chat-approval or signal block', async () => {
    const { clock, store, timers, actions } = setup()
    put(store, { key: 'a', kind: 'approval', title: 'R', who: 'b', board: 'main', taskId: 'a', at: T0 })
    put(store, { key: 'c', kind: 'chat-approval', title: 'C', who: 'b', at: T0, sessionId: 's' })
    put(store, { ...question('s'), signal: { type: '2fa', origin: 'x' } })
    put(store, { ...question('cap'), blockKind: 'capability' })
    clock.t = T0 + 500 * H
    await timers.tick()
    expect(actions.closeWithoutAnswer).not.toHaveBeenCalled()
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
    const t2 = new InboxTimers(store2, a.actions, (n) => notified2.push(...n), () => a.clock.t)
    await t2.tick()
    expect(notified2).toEqual([])
  })

  it('a failing close is retried next tick and never throws', async () => {
    const { clock, store, timers, actions, notified } = setup()
    put(store, question())
    clock.t = T0 + 24 * H
    await timers.tick()
    clock.t = T0 + 72 * H
    actions.closeWithoutAnswer.mockRejectedValueOnce(new Error('boom'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(timers.tick()).resolves.toBeUndefined()
    expect(notified.filter((n) => n.title.startsWith('Closed: no answer'))).toEqual([])
    await timers.tick()
    expect(notified.filter((n) => n.title.startsWith('Closed: no answer'))).toHaveLength(1)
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

  it('a snooze end counts as the reminder: no second notification, close >= 48h later', async () => {
    const { clock, store, timers, notified, actions } = setup()
    put(store, question())
    clock.t = T0 + 24 * H
    await timers.tick() // reminded at 24h
    store.snooze('kanban:main:t1', T0 + 80 * H)
    clock.t = T0 + 80 * H
    await timers.tick()
    expect(notified.map((n) => n.title)).toEqual(['Still waiting for your answer', 'Stuck'])
    clock.t = T0 + 81 * H
    await timers.tick()
    clock.t = T0 + 128 * H - 1
    await timers.tick()
    expect(actions.closeWithoutAnswer).not.toHaveBeenCalled()
    expect(notified).toHaveLength(2)
    clock.t = T0 + 128 * H
    await timers.tick()
    expect(actions.closeWithoutAnswer).toHaveBeenCalledTimes(1)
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
