// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'
import type { StuckTask } from '../../shared/home'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { InboxStore } from './store'
import { StateFile } from '../state-file'
import { StuckPoller } from './stuck-poller'
import { fetchStuckTasks } from '../home'

const task = (o: Partial<StuckTask> = {}): StuckTask => ({
  board: 'main', id: 't1', title: 'Task', assignee: 'ada', status: 'running', kind: 'stale_running',
  severity: 'error', title_en: 'x', detail: 'd', at: 100, more: 0, ...o
})

function setup() {
  let now = 10_000
  let tasks: StuckTask[] | Error = []
  const store = new InboxStore(new StateFile(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'stuck-')), 'state.json')), () => now)
  const poller = new StuckPoller(async () => { if (tasks instanceof Error) throw tasks; return tasks }, store, () => now)
  return { store, poller, set: (t: StuckTask[] | Error) => { tasks = t }, tick: (s: number) => { now += s } }
}

describe('StuckPoller', () => {
  it('error diagnostics become stuck items at once', async () => {
    const s = setup()
    s.set([task()])
    const out = await s.poller.pollOnce()
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ key: 'stuck:main:t1', kind: 'stuck', title: 'Task', who: 'ada', at: 100, stuck: { kind: 'stale_running', severity: 'error', detail: 'd', status: 'running', more: 0 } })
    expect(s.store.items().map((i) => i.key)).toEqual(['stuck:main:t1'])
  })

  it('a flapped item keeps its first-seen age as firstAt', async () => {
    const s = setup()
    s.set([task()])
    await s.poller.pollOnce()
    const first = s.store.items()[0].firstAt
    s.set([])
    s.tick(600)
    await s.poller.pollOnce()
    s.set([task()])
    s.tick(600)
    await s.poller.pollOnce()
    expect(s.store.items()[0].firstAt).toBe(first)
  })

  it('a warning waits two hours', async () => {
    const s = setup()
    s.set([task({ severity: 'warning', assignee: null, at: 0 })])
    expect(await s.poller.pollOnce()).toEqual([])
    s.tick(7199)
    expect(await s.poller.pollOnce()).toEqual([])
    s.tick(1)
    const out = await s.poller.pollOnce()
    expect(out).toHaveLength(1)
    expect(out[0].who).toBe('default')
    expect(out[0].at).toBe(10_000 + 7200)
  })

  it('a task already in inbox as blocked is not duplicated', async () => {
    const s = setup()
    s.store.upsertExternal({ key: 'kanban:main:t1', kind: 'blocked', title: 'T', who: 'ada', board: 'main', taskId: 't1', at: 1 })
    s.set([task()])
    expect(await s.poller.pollOnce()).toEqual([])
    expect(s.store.items().some((i) => i.kind === 'stuck')).toBe(false)
  })

  it('a fetch failure keeps the existing items', async () => {
    const s = setup()
    s.set([task()])
    await s.poller.pollOnce()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    s.set(new Error('down'))
    expect(await s.poller.pollOnce()).toEqual([])
    expect(s.store.items().map((i) => i.key)).toEqual(['stuck:main:t1'])
  })

  it('flapping within an hour does not notify twice', async () => {
    const s = setup()
    s.set([task()])
    expect(await s.poller.pollOnce()).toHaveLength(1)
    s.set([])
    s.tick(300)
    await s.poller.pollOnce()
    expect(s.store.items()).toHaveLength(0)
    s.set([task()])
    s.tick(300)
    expect(await s.poller.pollOnce()).toEqual([])
    expect(s.store.items()).toHaveLength(1)
  })

  it('persists once per poll for first-seen bookkeeping', async () => {
    const s = setup()
    const spy = vi.spyOn(s.store, 'firstSeenAt')
    s.set([task(), task({ id: 't2' }), task({ id: 't3' })])
    await s.poller.pollOnce()
    expect(spy).not.toHaveBeenCalled()
  })

  it('a failing strict diagnostics fetch leaves existing stuck items untouched', async () => {
    let now = 10_000
    const store = new InboxStore(new StateFile(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'stuck-')), 'state.json')), () => now)
    const get = vi.fn(async (p: string, q?: { board?: string }) => {
      if (p.endsWith('/boards')) return { boards: [{ slug: 'a' }, { slug: 'b' }] }
      if (q?.board === 'b' && fail) throw new Error('503')
      if (q?.board === 'a')
        return { diagnostics: [{ task_id: 't1', task_title: 'Task', task_status: 'running', task_assignee: 'ada', diagnostics: [{ kind: 'stale_running', severity: 'error', last_seen_at: 100 }] }] }
      return { diagnostics: [] }
    })
    let fail = false
    const poller = new StuckPoller(() => fetchStuckTasks({ get } as never, { strict: true }), store, () => now)
    await poller.pollOnce()
    expect(store.items().map((i) => i.key)).toEqual(['stuck:a:t1'])
    fail = true
    now += 600
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await poller.pollOnce()
    expect(store.items().map((i) => i.key)).toEqual(['stuck:a:t1'])
  })
})

describe('StuckPoller: whose stuck task it is', () => {
  function setupWith(creators: Record<string, string | null>) {
    const now = 10_000
    let tasks: StuckTask[] = []
    const store = new InboxStore(new StateFile(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'stuck-')), 'state.json')), () => now)
    const creatorOf = vi.fn(async (_b: string, id: string) => creators[id] ?? null)
    const poller = new StuckPoller(async () => tasks, store, () => now, creatorOf)
    return { store, poller, creatorOf, set: (t: StuckTask[]) => { tasks = t } }
  }

  it('a bot-created stuck task is the orchestrator\'s, not the user\'s', async () => {
    const s = setupWith({ t1: 'default' })
    s.set([task()])
    expect(await s.poller.pollOnce()).toEqual([])
    expect(s.store.items()).toEqual([])
  })
  it('the user\'s own stuck task still becomes an item', async () => {
    const s = setupWith({ t1: 'user' })
    s.set([task()])
    await s.poller.pollOnce()
    expect(s.store.items().map((i) => i.key)).toEqual(['stuck:main:t1'])
  })
  it('tasks stranded in ready fold into one dispatcher item, whoever created them', async () => {
    const s = setupWith({ t1: 'default', t2: 'user', t3: 'nim' })
    const stranded = (id: string, title: string, at: number) => task({ id, title, status: 'ready', kind: 'stranded_in_ready', severity: 'critical', at })
    s.set([stranded('t1', 'One', 50), stranded('t2', 'Two', 70), stranded('t3', 'Three', 60)])
    const out = await s.poller.pollOnce()
    expect(out).toHaveLength(1)
    const [it0] = s.store.items()
    expect(it0).toMatchObject({ key: 'stuck:system:stranded', kind: 'stuck', title: '3 tasks are not starting', at: 70, stuck: { kind: 'stranded_in_ready', severity: 'critical', status: 'ready', more: 0 } })
    expect(it0.taskId).toBeUndefined()
    expect(it0.stuck?.tasks).toEqual([
      { id: 't1', board: 'main', title: 'One', assignee: expect.anything() },
      { id: 't2', board: 'main', title: 'Two', assignee: expect.anything() },
      { id: 't3', board: 'main', title: 'Three', assignee: expect.anything() }
    ])
  })
  it('the creator is looked up once per task', async () => {
    const s = setupWith({ t1: 'user' })
    s.set([task()])
    await s.poller.pollOnce()
    await s.poller.pollOnce()
    expect(s.creatorOf).toHaveBeenCalledTimes(1)
  })
})
