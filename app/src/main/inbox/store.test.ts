// @vitest-environment node
import { describe, it, expect, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { InboxStore } from './store'
import { StateFile } from '../state-file'
import type { KanbanEvent } from './kanban-feed'
import { InboxActions } from './actions'
import type { InboxItem } from '../../shared/inbox'
import { SIGNAL_FENCE } from '../../shared/signals'

const dirs: string[] = []
function tmpFile(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-'))
  dirs.push(d)
  return path.join(d, 'state.json')
}
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }) })

const ev = (id: number, kind: string, payload: Record<string, unknown> | null = null, task = 't1'): KanbanEvent => ({
  id, task_id: task, run_id: null, kind, payload, created_at: 1000 + id, board: 'main'
})
const lookup = vi.fn(async (_b: string, id: string) => ({ title: `Task ${id}`, assignee: 'bot' as string | null }))
const mk = (file = tmpFile()) => ({ file, store: new InboxStore(new StateFile(file), () => 2000) })

describe('InboxStore ask signal', () => {
  const askReason = 'I asked.\n\n```' + SIGNAL_FENCE + '\n{"type":"ask","ask_id":"ask_1"}\n```'
  const blockedEv = () => ev(1, 'blocked', { reason: askReason })
  const askItem = (taskId: string): InboxItem => ({
    key: 'ask:seo:' + taskId, kind: 'ask', title: 'Q', who: 'seo', at: 1990,
    ask: { askId: 'ask_1', question: 'Q', expectsAnswer: true, profile: 'seo', taskId, board: 'main' }
  } as InboxItem)
  it('an open ask absorbs the blocked event for its task', async () => {
    const { store } = mk()
    store.upsertExternal(askItem('t1'))
    expect(await store.apply('main', [blockedEv()], 1, lookup)).toEqual([])
    expect(store.items().some((i) => i.key === 'kanban:main:t1')).toBe(false)
  })
  it('an ask signal without an open ask becomes a plain blocked item', async () => {
    const { store } = mk()
    await store.apply('main', [blockedEv()], 1, lookup)
    const it = store.items().find((i) => i.key === 'kanban:main:t1')
    expect(it?.kind).toBe('blocked')
    expect(it?.signal).toBeUndefined()
  })
  it('an ask with another task id does not absorb', async () => {
    const { store } = mk()
    store.upsertExternal(askItem('t2'))
    await store.apply('main', [blockedEv()], 1, lookup)
    expect(store.items().some((i) => i.key === 'kanban:main:t1')).toBe(true)
  })
  it('an ask for the same task id on another board does not absorb', async () => {
    const { store } = mk()
    store.upsertExternal({ ...askItem('t1'), ask: { ...askItem('t1').ask!, board: 'other' } })
    await store.apply('main', [blockedEv()], 1, lookup)
    expect(store.items().some((i) => i.key === 'kanban:main:t1')).toBe(true)
  })
  it('reconcileBoard never removes an ask item', () => {
    const { store } = mk()
    store.upsertExternal(askItem('t1'))
    store.reconcileBoard('main', { t1: 'running' }, 999)
    expect(store.items().some((i) => i.kind === 'ask')).toBe(true)
  })
})

describe('InboxStore', () => {
  it('maps a persisted package-12 signal (tipus/miert/mihez) to the new shape and drops an unmappable one', () => {
    const file = tmpFile()
    const base = { kind: 'blocked', title: 'T', who: 'nim', at: 1990 }
    fs.writeFileSync(file, JSON.stringify({
      v: 1, cursors: {}, cron: {}, dismissed: [], seenEventIds: [], selfActed: {},
      items: [
        { ...base, key: 'a', signal: { tipus: 'vault-kulcs', origin: 'tiktok.com', miert: 'For posting' } },
        { ...base, key: 'b', signal: { tipus: 'hozzaferes', mihez: 'GA4', miert: 'report' } },
        { ...base, key: 'c', signal: { tipus: 'something' } },
        { ...base, key: 'd' }
      ]
    }))
    const byKey = Object.fromEntries(mk(file).store.items().map((i) => [i.key, i]))
    expect(byKey.a.signal).toEqual({ type: 'vault-key', origin: 'tiktok.com', reason: 'For posting' })
    expect(byKey.b.signal).toEqual({ type: 'access', target: 'GA4', reason: 'report' })
    expect('signal' in byKey.c).toBe(false)
    expect('signal' in byKey.d).toBe(false)
  })
  it('a pending chat-approval is never pruned by age', () => {
    const { store } = mk()
    const old = 2000 - 30 * 24 * 3600
    store.upsertExternal({ key: 'chat:s1:srq-1', kind: 'chat-approval', title: 'Chat', who: 'default', at: old, sessionId: 's1' })
    store.upsertCron({ key: 'cron:j:r', kind: 'done', title: 'old', who: 'cron', at: old })
    expect(store.items().map((i) => i.key)).toEqual(['chat:s1:srq-1'])
  })

  it('an open failed kanban to-do and any failed cron to-do are never pruned by age', () => {
    const { store } = mk()
    const old = 2000 - 30 * 24 * 3600
    store.upsertExternal({ key: 'kanban:main:t9', kind: 'failed', title: 'F', who: 'bot', board: 'main', taskId: 't9', at: old })
    store.upsertCron({ key: 'cron:j:r1', kind: 'failed', title: 'E', who: 'cron', jobId: 'j', runId: 'r1', escalated: true, at: old })
    store.upsertCron({ key: 'cron:j:r0', kind: 'failed', title: 'plain', who: 'cron', jobId: 'j', runId: 'r0', at: old })
    expect(store.items().map((i) => i.key).sort()).toEqual(['cron:j:r0', 'cron:j:r1', 'kanban:main:t9'])
  })

  it('upsertExternal adds a new item once (new-item semantics like upsertCron) and persists it', () => {
    const { file, store } = mk()
    const changed = vi.fn()
    store.on('changed', changed)
    const item = { key: 'chat:s1:srq-1', kind: 'chat-approval' as const, title: 'Chat', who: 'default', at: 2000, sessionId: 's1' }
    expect(store.upsertExternal(item)).toBe(true)
    expect(store.upsertExternal({ ...item })).toBe(false)
    expect(changed).toHaveBeenCalledTimes(2)
    expect(new InboxStore(new StateFile(file), () => 2000).items()).toEqual([{ ...item, firstAt: 2000 }])
    store.resolve(item.key)
    expect(store.items()).toEqual([])
  })

  it('adds new item and returns it', async () => {
    const { store } = mk()
    const added = await store.apply('main', [ev(1, 'review_requested')], 1, lookup)
    expect(added.map((i) => i.key)).toEqual(['kanban:main:t1'])
    expect(store.items()[0].title).toBe('Task t1')
  })
  it('completed replaces earlier approval for same task with done', async () => {
    const { store } = mk()
    await store.apply('main', [ev(1, 'review_requested')], 1, lookup)
    const added = await store.apply('main', [ev(2, 'completed', { summary: 's' })], 2, lookup)
    expect(store.items()).toHaveLength(1)
    expect(store.items()[0]).toMatchObject({ kind: 'done', summary: 's' })
    expect(added).toHaveLength(1)
  })
  it('resolves item when task leaves review', async () => {
    const { store } = mk()
    await store.apply('main', [ev(1, 'review_requested')], 1, lookup)
    await store.apply('main', [ev(2, 'review_reopened')], 2, lookup)
    expect(store.items()).toEqual([])
  })
  it('ignores duplicate event ids', async () => {
    const { store } = mk()
    const e = ev(1, 'review_requested')
    await store.apply('main', [e, e], 1, lookup)
    expect(store.items()).toHaveLength(1)
    expect(await store.apply('main', [e], 1, lookup)).toEqual([])
    expect(store.items()).toHaveLength(1)
  })
  it('ignores events at or below the board cursor', async () => {
    const { store } = mk()
    await store.apply('main', [ev(5, 'created')], 5, lookup)
    expect(await store.apply('main', [ev(4, 'review_requested', null, 'x')], 5, lookup)).toEqual([])
    expect(store.items()).toEqual([])
  })
  it('dismiss hides item and survives reload', async () => {
    const { store, file } = mk()
    await store.apply('main', [ev(1, 'review_requested')], 1, lookup)
    store.dismiss('kanban:main:t1')
    expect(store.items()).toEqual([])
    expect(new InboxStore(new StateFile(file)).items()).toEqual([])
  })
  it('new event for a dismissed key re-surfaces it', async () => {
    const { store } = mk()
    await store.apply('main', [ev(1, 'review_requested')], 1, lookup)
    store.dismiss('kanban:main:t1')
    const added = await store.apply('main', [ev(2, 'review_requested')], 2, lookup)
    expect(added).toHaveLength(1)
    expect(store.items()).toHaveLength(1)
  })
  it('seeds open review and blocked tasks on first run without notifying', async () => {
    const { store } = mk()
    const changed = vi.fn()
    store.on('changed', changed)
    store.seedOpen('main', [
      { id: 'a', title: 'A', assignee: 'x', status: 'review' },
      { id: 'b', title: 'B', assignee: null, status: 'blocked' },
      { id: 'c', title: 'C', assignee: 'x', status: 'done' }
    ])
    expect(store.items().map((i) => [i.key, i.kind]).sort())
      .toEqual([['kanban:main:a', 'approval'], ['kanban:main:b', 'blocked']])
    expect(await store.apply('main', [], 1, lookup)).toEqual([])
  })
  it('cursor persisted per board', async () => {
    const { store, file } = mk()
    await store.apply('main', [], 9, lookup)
    await store.apply('other', [], 3, lookup)
    const s2 = new InboxStore(new StateFile(file))
    expect(s2.cursor('main')).toBe(9)
    expect(s2.cursor('other')).toBe(3)
    expect(s2.cursor('nope')).toBeUndefined()
  })
  it('caches lookups per board and task', async () => {
    const { store } = mk()
    const l = vi.fn(lookup)
    await store.apply('main', [ev(1, 'review_requested'), ev(2, 'blocked', { reason: 'r' })], 2, l)
    expect(l).toHaveBeenCalledTimes(1)
  })
  it('cron upsert, cursor, items sorted desc, resolve', () => {
    const file = tmpFile()
    const store = new InboxStore(new StateFile(file), () => 100)
    const item = { key: 'cron:j:r1', kind: 'cron' as const, title: 'J', who: 'cron', jobId: 'j', runId: 'r1', at: 50 }
    expect(store.upsertCron(item)).toBe(true)
    expect(store.upsertCron(item)).toBe(false)
    store.setCronCursor('j', 'r1')
    expect(new InboxStore(new StateFile(file)).cronCursor('j')).toBe('r1')
    store.upsertCron({ ...item, key: 'cron:j:r2', runId: 'r2', at: 90 })
    expect(store.items().map((i) => i.key)).toEqual(['cron:j:r2', 'cron:j:r1'])
    store.resolve('cron:j:r2')
    expect(store.items()).toHaveLength(1)
  })
  it('keeps only the last 2000 seen ids', async () => {
    const { store, file } = mk()
    const evs = Array.from({ length: 2100 }, (_, i) => ev(i + 1, 'created'))
    await store.apply('main', evs, 2100, lookup)
    const st = JSON.parse(fs.readFileSync(file, 'utf8'))
    expect(st.seenEventIds).toHaveLength(2000)
    expect(st.v).toBe(2)
  })
  it('corrupt state file falls back to empty', () => {
    const file = tmpFile()
    fs.writeFileSync(file, '{not json')
    expect(new InboxStore(new StateFile(file)).items()).toEqual([])
  })
  it('lookup failure is not cached: next event retries and gets the real title', async () => {
    const { store } = mk()
    let n = 0
    const l = vi.fn(async (_b: string, id: string) => {
      if (n++ === 0) throw new Error('503')
      return { title: 'Real one', assignee: 'bot' as string | null }
    })
    await store.apply('main', [ev(1, 'blocked', { reason: 'r' })], 1, l)
    await store.apply('main', [ev(2, 'review_requested', null, 't1')], 2, l)
    expect(l).toHaveBeenCalledTimes(2)
    expect(store.items()[0].title).toBe('Real one')
  })
  it('evicts lookup cache on reassign/claim events', async () => {
    const { store } = mk()
    const l = vi.fn(lookup)
    await store.apply('main', [ev(1, 'review_requested'), ev(2, 'assigned'), ev(3, 'review_requested')], 3, l)
    expect(l).toHaveBeenCalledTimes(2)
  })
  it('seen ids are per board (two-board collision)', async () => {
    const { store } = mk()
    await store.apply('a', [{ ...ev(5, 'review_requested'), board: 'a' }], 5, lookup)
    const added = await store.apply('b', [{ ...ev(5, 'review_requested'), board: 'b' }], 5, lookup)
    expect(added.map((i) => i.key)).toEqual(['kanban:b:t1'])
  })
  it('review -> reopened -> review surfaces as new again', async () => {
    const { store } = mk()
    await store.apply('main', [ev(1, 'review_requested')], 1, lookup)
    await store.apply('main', [ev(2, 'review_reopened')], 2, lookup)
    const added = await store.apply('main', [ev(3, 'review_requested')], 3, lookup)
    expect(added).toHaveLength(1)
  })
  it('same-kind repeat is not new', async () => {
    const { store } = mk()
    await store.apply('main', [ev(1, 'review_requested')], 1, lookup)
    expect(await store.apply('main', [ev(2, 'review_requested')], 2, lookup)).toEqual([])
    expect(store.items()).toHaveLength(1)
  })
  it('prunes old done/cron/failed items, caps at 300, and trims dismissed', () => {
    let now = 1_000_000
    const file = tmpFile()
    const store = new InboxStore(new StateFile(file), () => now)
    const mkc = (n: number, at: number, kind: 'cron' | 'approval' = 'cron') =>
      ({ key: `cron:j:${n}`, kind, title: 't', who: 'cron', at })
    store.upsertCron(mkc(1, now - 8 * 86400))
    store.upsertCron(mkc(2, now - 8 * 86400, 'approval'))
    store.upsertCron(mkc(3, now))
    store.dismiss('cron:j:3')
    expect(store.items().map((i) => i.key)).toEqual(['cron:j:2'])
    store.resolve('cron:j:3')
    const st = JSON.parse(fs.readFileSync(file, 'utf8'))
    expect(st.items.map((i: { key: string }) => i.key)).toEqual(['cron:j:2'])
    expect(st.dismissed).toEqual([])
    for (let i = 10; i < 410; i++) store.upsertCron(mkc(i, now - i))
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).items.length).toBe(300)
    expect(store.items().some((i) => i.key === 'cron:j:2')).toBe(true)
  })

  describe('selfActed (own approve / requestChanges)', () => {
    it('requestChanges on a blocked item: unblocked, then a genuine completed still produces done', async () => {
      const { store } = mk()
      await store.apply('main', [ev(1, 'blocked', { reason: 'r' })], 1, lookup)
      const item = store.items()[0]
      const actions = new InboxActions({ send: async () => ({}) } as never, store)
      await actions.requestChanges(item, 'fix it')
      await store.apply('main', [ev(2, 'unblocked')], 2, lookup)
      const added = await store.apply('main', [ev(3, 'completed', { summary: 's' })], 3, lookup)
      expect(added.map((i) => i.kind)).toEqual(['done'])
    })

    it('approve: the following completed event yields no item and no new-item return', async () => {
      const { store } = mk()
      await store.apply('main', [ev(1, 'review_requested')], 1, lookup)
      store.markSelfActed('kanban:main:t1')
      store.resolve('kanban:main:t1')
      const added = await store.apply('main', [ev(2, 'completed', { summary: 's' })], 2, lookup)
      expect(added).toEqual([])
      expect(store.items()).toEqual([])
      // consumed once: a later completed (e.g. re-run) surfaces normally
      const again = await store.apply('main', [ev(3, 'completed')], 3, lookup)
      expect(again.map((i) => i.kind)).toEqual(['done'])
    })

    it('completed arriving before the item is resolved still yields nothing', async () => {
      const { store } = mk()
      await store.apply('main', [ev(1, 'review_requested')], 1, lookup)
      store.markSelfActed('kanban:main:t1')
      const added = await store.apply('main', [ev(2, 'completed')], 2, lookup)
      expect(added).toEqual([])
      expect(store.items().map((i) => i.kind)).toEqual(['approval'])
      store.resolve('kanban:main:t1')
      expect(store.items()).toEqual([])
    })

    it('requestChanges: the following review_reopened event is consumed', async () => {
      const { store } = mk()
      await store.apply('main', [ev(1, 'review_requested')], 1, lookup)
      store.markSelfActed('kanban:main:t1')
      store.resolve('kanban:main:t1')
      const added = await store.apply('main', [ev(2, 'review_reopened')], 2, lookup)
      expect(added).toEqual([])
      expect(store.items()).toEqual([])
      const added2 = await store.apply('main', [ev(3, 'completed')], 3, lookup)
      expect(added2.map((i) => i.kind)).toEqual(['done'])
    })

    it('is persisted and expires after 1 h', async () => {
      const file = tmpFile()
      let now = 2000
      const s1 = new InboxStore(new StateFile(file), () => now)
      s1.markSelfActed('kanban:main:t1')
      s1.markSelfActed('kanban:main:t2')
      const s2 = new InboxStore(new StateFile(file), () => now)
      expect(await s2.apply('main', [ev(1, 'completed', null, 't1')], 1, lookup)).toEqual([])
      now += 3601
      const added = await s2.apply('main', [ev(2, 'completed', null, 't2')], 2, lookup)
      expect(added.map((i) => i.key)).toEqual(['kanban:main:t2'])
    })

    it('clearSelfActed drops the entry', async () => {
      const { store } = mk()
      store.markSelfActed('kanban:main:t1')
      store.clearSelfActed('kanban:main:t1')
      const added = await store.apply('main', [ev(1, 'completed')], 1, lookup)
      expect(added).toHaveLength(1)
    })
  })

  describe('reconcile', () => {
    const seed = (store: InboxStore) =>
      store.seedOpen('main', [
        { id: 'a', title: 'A', assignee: null, status: 'review' },
        { id: 'b', title: 'B', assignee: null, status: 'blocked' },
        { id: 'c', title: 'C', assignee: null, status: 'review' }
      ])

    it('resolves open approval/blocked items whose task left review/blocked or vanished', async () => {
      const { store } = mk()
      seed(store)
      await store.apply('main', [ev(5, 'completed', null, 'd')], 5, lookup)
      store.reconcileBoard('main', { a: 'review', b: 'running' }, 10)
      expect(store.items().map((i) => i.key).sort()).toEqual(['kanban:main:a', 'kanban:main:d'])
    })

    it('drops blocked items whose task does not wait for a human (gate/dependency)', () => {
      const { store } = mk()
      seed(store)
      store.reconcileBoard('main', { a: 'review', b: 'blocked', c: 'review' }, 10, { b: null })
      expect(store.items().map((i) => i.key).sort()).toEqual(['kanban:main:a', 'kanban:main:c'])
      const { store: s2 } = mk()
      seed(s2)
      s2.reconcileBoard('main', { a: 'review', b: 'blocked', c: 'review' }, 10, { b: 'needs_input' })
      expect(s2.items()).toHaveLength(3)
    })

    it('keeps items newer than the snapshot', async () => {
      const { store } = mk()
      await store.apply('main', [ev(20, 'review_requested', null, 'n')], 20, lookup)
      store.reconcileBoard('main', {}, 10)
      expect(store.items().map((i) => i.key)).toEqual(['kanban:main:n'])
    })

    it('ignores other boards', async () => {
      const { store } = mk()
      seed(store)
      store.reconcileBoard('other', {}, 10)
      expect(store.items()).toHaveLength(3)
    })

    it('resolveBoard drops every item of an archived/vanished board', async () => {
      const { store } = mk()
      seed(store)
      await store.apply('main', [ev(5, 'completed', null, 'd')], 5, lookup)
      store.upsertCron({ key: 'cron:j:1', kind: 'cron', title: 't', who: 'cron', at: 2000 })
      store.resolveBoard('main')
      expect(store.items().map((i) => i.key)).toEqual(['cron:j:1'])
    })

    it('openKanbanBoards lists boards with open approval/blocked items; kanbanBoards any item', async () => {
      const { store } = mk()
      seed(store)
      await store.apply('x', [{ ...ev(5, 'completed', null, 'd'), board: 'x' }], 5, lookup)
      expect(store.openKanbanBoards()).toEqual(['main'])
      expect(store.kanbanBoards().sort()).toEqual(['main', 'x'])
    })
  })

  describe('answered (reply state)', () => {
    const blockedAt = (at: number) => ({ key: 'kanban:main:t1', kind: 'blocked' as const, title: 'T', who: 'bot', board: 'main', taskId: 't1', at })
    it('a later upsert of a kanban item carries reply.previous; an earlier one does not', () => {
      const { store } = mk()
      store.markAnswered('kanban:main:t1', 'Yes')
      store.upsertExternal(blockedAt(1999))
      expect(store.items()[0].reply).toBeUndefined()
      store.upsertExternal(blockedAt(2001))
      expect(store.items()[0].reply).toEqual({ previous: 'Yes', at: 2000 })
    })
    it('no answer, no reply; other tasks are unaffected', () => {
      const { store } = mk()
      store.markAnswered('kanban:main:t2', 'x')
      store.upsertExternal(blockedAt(2001))
      expect(store.items()[0].reply).toBeUndefined()
    })
    it('persists across restarts', () => {
      const file = tmpFile()
      new InboxStore(new StateFile(file), () => 1000).markAnswered('kanban:main:t1', 'old')
      const s = new InboxStore(new StateFile(file), () => 1500)
      s.upsertExternal(blockedAt(1600))
      expect(s.items()[0].reply?.previous).toBe('old')
    })
    it('entries older than 30 days are pruned on load', () => {
      const file = tmpFile()
      new InboxStore(new StateFile(file), () => 1000).markAnswered('kanban:main:t1', 'old')
      const late = 1000 + 31 * 24 * 3600
      const s = new InboxStore(new StateFile(file), () => late)
      s.upsertExternal(blockedAt(late))
      expect(s.items()[0].reply).toBeUndefined()
    })
  })

  describe('v2: firstAt, snooze, close, stuck', () => {
    const blockedItem = (extra: Partial<InboxItem> = {}): InboxItem => ({ key: 'kanban:main:t1', kind: 'blocked', title: 'T', who: 'bot', board: 'main', taskId: 't1', at: 100, sourceEventId: 1, ...extra })
    const stuck = (id: string, at = 100): InboxItem => ({
      key: `stuck:main:${id}`, kind: 'stuck', title: id, who: 'bot', board: 'main', taskId: id, at,
      stuck: { kind: 'stale_running', severity: 'error', detail: 'd', status: 'running', more: 0 }
    })

    it('migrates v1 state to v2 with firstAt = at, and loads safely from a corrupt or missing file', () => {
      const file = tmpFile()
      fs.writeFileSync(file, JSON.stringify({ v: 1, cursors: {}, cron: {}, dismissed: [], seenEventIds: [], selfActed: {}, items: [{ key: 'a', kind: 'blocked', title: 'T', who: 'x', at: 1990 }, null] }))
      const { store } = mk(file)
      expect(store.items().map((i) => [i.key, i.firstAt])).toEqual([['a', 1990]])
      store.markNotified('x')
      expect(JSON.parse(fs.readFileSync(file, 'utf8')).v).toBe(2)
      const bad = tmpFile()
      fs.writeFileSync(bad, '{not json')
      expect(mk(bad).store.items()).toEqual([])
      expect(mk(bad).store.wasNotified('x')).toBe(false)
      expect(new InboxStore(new StateFile(tmpFile()), () => 2000).items()).toEqual([])
      const odd = tmpFile()
      fs.writeFileSync(odd, JSON.stringify({ v: 1, firstSeen: 'x', notified: 5, items: 'no' }))
      expect(mk(odd).store.items()).toEqual([])
    })

    it('firstAt survives an update of the same key', () => {
      const { store } = mk()
      store.upsertExternal({ key: 'chat:s:r', kind: 'chat-approval', title: 'C', who: 'p', at: 100 })
      store.upsertExternal({ key: 'chat:s:r', kind: 'chat-approval', title: 'C', who: 'p', at: 200 })
      expect(store.items()[0]).toMatchObject({ firstAt: 100, at: 200 })
    })

    it('a new event on an activity-snoozed item brings it back as new', async () => {
      const { store } = mk()
      await store.apply('main', [ev(1, 'blocked', { reason: 'r' })], 1, lookup)
      store.snooze('kanban:main:t1', 'activity')
      expect(store.items()[0].snoozedUntil).toBe('activity')
      const added = await store.apply('main', [ev(2, 'blocked', { reason: 'r2' })], 2, lookup)
      expect(added).toHaveLength(1)
      expect(store.items()[0].snoozedUntil).toBeUndefined()
    })

    it('an identical re-upsert keeps the snooze and the reminder', () => {
      const { store } = mk()
      store.upsertExternal(blockedItem())
      store.snooze('kanban:main:t1', 5000)
      store.markReminded('kanban:main:t1')
      expect(store.upsertExternal(blockedItem())).toBe(false)
      expect(store.items()[0]).toMatchObject({ snoozedUntil: 5000, remindedAt: 2000 })
      store.unsnooze('kanban:main:t1')
      expect(store.items()[0].snoozedUntil).toBeUndefined()
    })

    it('close marks the item closed and clears the snooze; a new event reopens it as new', () => {
      const { store } = mk()
      store.upsertExternal(blockedItem())
      store.snooze('kanban:main:t1', 5000)
      store.close('kanban:main:t1', 'no-answer')
      expect(store.items()[0]).toMatchObject({ closed: { at: 2000, reason: 'no-answer' } })
      expect(store.items()[0].snoozedUntil).toBeUndefined()
      expect(store.upsertExternal(blockedItem())).toBe(false)
      expect(store.items()[0].closed).toBeDefined()
      expect(store.upsertExternal(blockedItem({ sourceEventId: 2 }))).toBe(true)
      expect(store.items()[0].closed).toBeUndefined()
    })

    it('closed items stay 24h then prune', () => {
      const file = tmpFile()
      let t = 2000
      const store = new InboxStore(new StateFile(file), () => t)
      store.upsertExternal(blockedItem({ at: 1900 }))
      store.close('kanban:main:t1', 'expired')
      t = 2000 + 24 * 3600 - 1
      store.upsertCron({ key: 'cron:j:r', kind: 'done', title: 'x', who: 'cron', at: t })
      expect(store.items().map((i) => i.key)).toContain('kanban:main:t1')
      t = 2000 + 24 * 3600 + 1
      store.upsertCron({ key: 'cron:j:r2', kind: 'done', title: 'x', who: 'cron', at: t })
      expect(store.items().map((i) => i.key)).not.toContain('kanban:main:t1')
    })

    it('the reject echo does not re-create the item', async () => {
      const { store } = mk()
      await store.apply('main', [ev(1, 'blocked', { reason: 'r' })], 1, lookup)
      const actions = new InboxActions({ send: async () => ({}) } as never, store)
      await actions.reject(store.items()[0], 'no')
      // Answered: the item stays as closed ("Done today"), nothing is open.
      expect(store.items().filter((i) => !i.closed)).toEqual([])
      const added = await store.apply('main', [ev(2, 'blocked', { reason: 'Denied from Nisso: no' })], 2, lookup)
      expect(added).toEqual([])
      expect(store.items().filter((i) => !i.closed)).toEqual([])
    })

    it('reconcile removes snoozed items whose task left blocked but keeps closed ones until the prune', () => {
      const { store } = mk()
      store.upsertExternal(blockedItem())
      store.upsertExternal(blockedItem({ key: 'kanban:main:t2', taskId: 't2' }))
      store.snooze('kanban:main:t1', 'activity')
      store.close('kanban:main:t2', 'no-answer')
      store.reconcileBoard('main', { t1: 'running', t2: 'running' }, 10)
      expect(store.items().map((i) => i.key)).toEqual(['kanban:main:t2'])
    })

    it('reconcile backfills blockKind on legacy blocked items', () => {
      const { store } = mk()
      store.upsertExternal(blockedItem())
      store.reconcileBoard('main', { t1: 'blocked' }, 10, { t1: 'capability' })
      expect(store.items()[0].blockKind).toBe('capability')
    })

    it('a server-side resolve event keeps a closed item', async () => {
      const { store } = mk()
      store.upsertExternal(blockedItem())
      store.close('kanban:main:t1', 'answered')
      await store.apply('main', [{ id: 5, task_id: 't1', board: 'main', kind: 'unblocked', created_at: 9, payload: null } as never], 5, async () => ({ title: 'T', assignee: null }))
      expect(store.items()).toHaveLength(1)
      expect(store.items()[0].closed).toBeDefined()
    })

    it('unsnooze counts as the reminder', () => {
      const { store } = mk()
      store.upsertExternal(blockedItem())
      store.snooze('kanban:main:t1', 5)
      store.unsnooze('kanban:main:t1')
      expect(store.items()[0].snoozedUntil).toBeUndefined()
      expect(store.items()[0].remindedAt).toBeDefined()
    })

    it('reconcile leaves stuck items alone', () => {
      const { store } = mk()
      store.upsertStuck([stuck('t1')])
      store.reconcileBoard('main', { t1: 'running' }, 10)
      expect(store.items()).toHaveLength(1)
      expect(store.openKanbanBoards()).toEqual([])
    })

    it('upsertStuck replaces the snapshot and reports only new keys', () => {
      const { store } = mk()
      expect(store.upsertStuck([stuck('A'), stuck('B')]).map((i) => i.key)).toEqual(['stuck:main:A', 'stuck:main:B'])
      store.snooze('stuck:main:B', 9999)
      expect(store.upsertStuck([stuck('B', 500), stuck('C')]).map((i) => i.key)).toEqual(['stuck:main:C'])
      const byKey = Object.fromEntries(store.items().map((i) => [i.key, i]))
      expect(Object.keys(byKey).sort()).toEqual(['stuck:main:B', 'stuck:main:C'])
      expect(byKey['stuck:main:B']).toMatchObject({ firstAt: 100, at: 100, snoozedUntil: 9999 })
    })

    it('upsertStuck keeps `at` for an unchanged item but takes the new one on escalation', () => {
      const { store } = mk()
      store.upsertStuck([stuck('A', 100)])
      store.upsertStuck([stuck('A', 700)])
      expect(store.items()[0].at).toBe(100)
      store.upsertStuck([{ ...stuck('A', 900), stuck: { kind: 'stale_running', severity: 'critical', detail: 'd', status: 'running', more: 0 } as never }])
      expect(store.items()[0].at).toBe(900)
    })

    it('upsertStuck does not touch non-stuck items and keeps a closed stuck item closed', () => {
      const { store } = mk()
      store.upsertExternal(blockedItem())
      store.upsertStuck([stuck('A')])
      store.close('stuck:main:A', 'released')
      expect(store.upsertStuck([stuck('A')])).toEqual([])
      expect(store.items().find((i) => i.key === 'stuck:main:A')?.closed).toBeDefined()
      store.upsertStuck([])
      expect(store.items().map((i) => i.key)).toEqual(['kanban:main:t1'])
    })

    it('seedOpen carries the block kind', () => {
      const { store } = mk()
      store.seedOpen('main', [{ id: 'a', title: 'A', assignee: null, status: 'blocked', blockKind: 'capability' }])
      expect(store.items()[0]).toMatchObject({ blockKind: 'capability', firstAt: 2000 })
    })

    it('upsertStuck lifts a snooze when severity rises or the kind changes, but not otherwise', () => {
      const { store } = mk()
      const sev = (severity: 'warning' | 'error' | 'critical', kind = 'stale_running'): InboxItem => ({ ...stuck('A'), stuck: { kind, severity, detail: 'd', status: 'running', more: 0 } })
      store.upsertStuck([sev('warning')])
      store.snooze('stuck:main:A', 'activity')
      expect(store.upsertStuck([sev('warning')])).toEqual([])
      expect(store.items()[0].snoozedUntil).toBe('activity')
      expect(store.upsertStuck([sev('error')]).map((i) => i.key)).toEqual(['stuck:main:A'])
      expect(store.items()[0].snoozedUntil).toBeUndefined()
      store.snooze('stuck:main:A', 9999)
      expect(store.upsertStuck([sev('warning')])).toEqual([])
      expect(store.items()[0].snoozedUntil).toBe(9999)
      expect(store.upsertStuck([sev('warning', 'repeated_failures')])).toHaveLength(1)
      expect(store.items()[0].snoozedUntil).toBeUndefined()
    })

    it('a released stuck item reopens only after a poll in which it was absent', () => {
      const { store } = mk()
      store.upsertStuck([stuck('A')])
      store.close('stuck:main:A', 'released')
      const worse = { ...stuck('A'), stuck: { ...stuck('A').stuck!, severity: 'critical' as const } }
      expect(store.upsertStuck([worse])).toEqual([])
      expect(store.items()[0].closed).toBeDefined()
      store.upsertStuck([])
      expect(store.upsertStuck([stuck('A')])).toHaveLength(1)
      expect(store.items()[0].closed).toBeUndefined()
    })

    it('firstSeenAt records once, persists, and forgets after the idle window', () => {
      const file = tmpFile()
      let t = 2000
      const store = new InboxStore(new StateFile(file), () => t)
      expect(store.firstSeenAt('stuck:main:A', 1000)).toBe(1000)
      expect(store.firstSeenAt('stuck:main:A', 1500)).toBe(1000)
      expect(new InboxStore(new StateFile(file), () => t).firstSeenAt('stuck:main:A', 1800)).toBe(1000)
      t = 1500 + 3601
      store.forgetFirstSeen(3600)
      expect(store.firstSeenAt('stuck:main:A', t)).toBe(t)
    })

    it('notified is persisted and capped at 200', () => {
      const file = tmpFile()
      const { store } = mk(file)
      for (let i = 0; i < 250; i++) store.markNotified(`k${i}`)
      expect(store.wasNotified('k0')).toBe(false)
      expect(store.wasNotified('k249')).toBe(true)
      expect(mk(file).store.wasNotified('k249')).toBe(true)
      expect(JSON.parse(fs.readFileSync(file, 'utf8')).notified).toHaveLength(200)
    })
  })

  it('the brief day survives a flood of item notifications and a restart', () => {
    const file = tmpFile()
    const { store } = mk(file)
    store.markNotified('brief:2026-12-08')
    for (let i = 0; i < 250; i++) store.markNotified(`k${i}`)
    expect(store.wasNotified('brief:2026-12-08')).toBe(true)
    expect(mk(file).store.wasNotified('brief:2026-12-08')).toBe(true)
  })

  it('an item turning escalated counts as new and lifts a snooze', () => {
    const { store } = mk()
    const base: InboxItem = { key: 'cron:j:r2', kind: 'failed', title: 'J', who: 'cron', jobId: 'j', runId: 'r2', at: 5 }
    expect(store.upsertCron(base)).toBe(true)
    store.snooze(base.key, 99999)
    expect(store.upsertCron(base)).toBe(false)
    expect(store.upsertCron({ ...base, escalated: true })).toBe(true)
    expect(store.items()[0].snoozedUntil).toBeUndefined()
    expect(store.upsertCron({ ...base, escalated: true })).toBe(false)
  })
})

describe('InboxStore: only the user\'s own tasks report back', () => {
  const by = (createdBy: string | null) => vi.fn(async (_b: string, id: string) => ({ title: `Task ${id}`, assignee: 'basil' as string | null, createdBy }))

  it('a task a bot created makes no done item (its result goes to the bot that asked)', async () => {
    const { store } = mk()
    expect(await store.apply('main', [ev(1, 'completed', { summary: 's' })], 1, by('default'))).toEqual([])
    expect(store.items()).toEqual([])
  })
  it('a failure of a bot-created task makes no item either', async () => {
    const { store } = mk()
    await store.apply('main', [ev(1, 'crashed', { error: 'x' })], 1, by('szovegiro'))
    expect(store.items()).toEqual([])
  })
  it('a bot-created task finishing clears its earlier open item', async () => {
    const { store } = mk()
    const look = by('default')
    await store.apply('main', [ev(1, 'review_requested')], 1, look)
    expect(store.items()).toHaveLength(1)
    await store.apply('main', [ev(2, 'completed', { summary: 's' })], 2, look)
    expect(store.items()).toEqual([])
  })
  it('a question or review from a bot-created task still reaches the user, with its creator', async () => {
    const { store } = mk()
    await store.apply('main', [ev(1, 'review_requested')], 1, by('default'))
    expect(store.items()[0]).toMatchObject({ kind: 'approval', createdBy: 'default' })
  })
  it.each([['user'], ['dashboard'], [null]])('a task created by %s still reports done', async (c) => {
    const { store } = mk()
    await store.apply('main', [ev(1, 'completed', { summary: 's' })], 1, by(c))
    expect(store.items()[0]).toMatchObject({ kind: 'done', summary: 's' })
  })
  it('purgeBotTasks drops open done/failed items of bot-created tasks, keeps the rest', async () => {
    const { store } = mk()
    await store.apply('main', [ev(1, 'completed', { summary: 'a' }, 't1'), ev(2, 'crashed', { error: 'b' }, 't2'), ev(3, 'completed', { summary: 'c' }, 't3'), ev(4, 'review_requested', null, 't4')], 4, lookup)
    expect(store.items()).toHaveLength(4)
    const creators: Record<string, string | null> = { t1: 'default', t2: 'nim', t3: 'user', t4: 'default' }
    const removed = await store.purgeBotTasks(async (_b, id) => creators[id])
    expect(removed).toBe(2)
    expect(store.items().map((i) => i.taskId).sort()).toEqual(['t3', 't4'])
  })
  it('purgeBotTasks keeps an item whose creator cannot be looked up', async () => {
    const { store } = mk()
    await store.apply('main', [ev(1, 'completed', { summary: 'a' })], 1, lookup)
    expect(await store.purgeBotTasks(async () => { throw new Error('down') })).toBe(0)
    expect(store.items()).toHaveLength(1)
  })
})
