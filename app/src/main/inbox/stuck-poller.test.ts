// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'
import type { StuckTask } from '../../shared/home'
import type { InboxItem } from '../../shared/inbox'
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

describe('StuckPoller: a task that waits for the owner', () => {
  const H = 3600
  const KEY = 'ask:nim:t1'
  const ask = (board = 'main', expectsAnswer = true): InboxItem => ({ key: KEY, kind: 'ask', title: 'Q?', who: 'nim', at: 10_000, ask: { askId: 'a1', question: 'Q?', expectsAnswer, profile: 'nim', taskId: 't1', board } })
  const waiting = (o: Partial<StuckTask> = {}) => task({ status: 'blocked', kind: 'stuck_in_blocked', severity: 'warning', ...o })
  const stuckKeys = (s: ReturnType<typeof setup>) => s.store.items().filter((i) => i.kind === 'stuck').map((i) => i.key)
  /** Polls every 5 minutes, as the app does. */
  const pass = async (s: ReturnType<typeof setup>, seconds: number) => {
    for (let t = 0; t < seconds; t += 300) {
      s.tick(300)
      await s.poller.pollOnce()
    }
  }

  it('is not stuck as well, however long the question is open', async () => {
    const s = setup()
    s.store.upsertExternal(ask())
    s.set([waiting()])
    await pass(s, 30 * H)
    s.set([task({ severity: 'critical' })])
    await pass(s, H)
    s.set([task({ kind: 'stranded_in_ready', status: 'ready', severity: 'critical' }), task({ id: 't2', kind: 'stranded_in_ready', status: 'ready', severity: 'critical' })])
    await pass(s, H)
    expect(stuckKeys(s)).toEqual(['stuck:system:stranded'])
    expect(s.store.items().find((i) => i.kind === 'stuck')?.stuck?.tasks?.map((t) => t.id)).toEqual(['t2'])
  })

  it('a stuck card leaves at once when the question opens', async () => {
    const s = setup()
    s.set([task(), task({ board: 'other' }), task({ id: 't2' })])
    await s.poller.pollOnce()
    s.store.upsertExternal(ask())
    expect(stuckKeys(s).sort()).toEqual(['stuck:main:t2', 'stuck:other:t1'])
    s.store.upsertExternal({ key: 'kanban:main:t2', kind: 'blocked', title: 'T', who: 'ada', board: 'main', taskId: 't2', question: true, at: 10_000 })
    expect(stuckKeys(s)).toEqual(['stuck:other:t1'])
    await s.poller.pollOnce()
    expect(stuckKeys(s)).toEqual(['stuck:other:t1'])
  })

  it('a question that opens while the poll is under way counts', async () => {
    const s = setup()
    const poller = new StuckPoller(async () => [task()], s.store, () => 10_000, async () => {
      s.store.upsertExternal(ask())
      return 'user'
    })
    expect(await poller.pollOnce()).toEqual([])
    expect(stuckKeys(s)).toEqual([])
  })

  it('a message, a question closed two hours ago and the same id on another board change nothing', async () => {
    for (const i of [ask('main', false), { ...ask(), closed: { at: 9_999, reason: 'answered' as const } }, ask('other')]) {
      const s = setup()
      s.store.upsertExternal(i)
      if (i.closed) s.store.close(i.key, 'answered')
      s.tick(2 * H)
      s.set([task()])
      await s.poller.pollOnce()
      expect(stuckKeys(s)).toEqual(['stuck:main:t1'])
    }
  })

  it.each([
    ['a warning', waiting()],
    ['an old claim that ran out', task({ severity: 'critical' })],
    ['a task that does not start', task({ kind: 'stranded_in_ready', status: 'ready', severity: 'critical' })]
  ])('%s starts its two hours when the question ends', async (_name, t) => {
    const s = setup()
    s.set([t])
    // Seen before the question too: that time does not count either.
    if (t.severity === 'warning') await pass(s, H)
    s.store.upsertExternal(ask())
    await pass(s, 5 * H)
    s.store.close(KEY, 'no-answer')
    await pass(s, 2 * H - 300)
    expect(stuckKeys(s)).toEqual([])
    await pass(s, 300)
    expect(stuckKeys(s)).toHaveLength(1)
  })

  it('a task that was stuck and notified before the question is notified of again after it, then flaps in silence', async () => {
    const s = setup()
    s.set([task()])
    expect(await s.poller.pollOnce()).toHaveLength(1)
    s.store.upsertExternal(ask())
    s.set([])
    await pass(s, 48 * H)
    s.store.close(KEY, 'answered')
    s.tick(300)
    await s.poller.pollOnce()
    s.tick(300)
    const failures = task({ kind: 'repeated_failures', at: 10_000 + 48 * H + 600 })
    s.set([failures])
    expect((await s.poller.pollOnce()).map((i) => i.key)).toEqual(['stuck:main:t1'])
    s.set([])
    await pass(s, 300)
    expect(stuckKeys(s)).toEqual([])
    s.set([failures])
    s.tick(300)
    expect(await s.poller.pollOnce()).toEqual([])
    expect(stuckKeys(s)).toEqual(['stuck:main:t1'])
  })

  it('one that is still stuck two hours after its question is notified of again', async () => {
    const s = setup()
    s.set([task()])
    expect(await s.poller.pollOnce()).toHaveLength(1)
    s.store.upsertExternal(ask())
    await pass(s, 5 * H)
    s.store.close(KEY, 'no-answer')
    await pass(s, 2 * H - 300)
    s.tick(300)
    expect((await s.poller.pollOnce()).map((i) => i.key)).toEqual(['stuck:main:t1'])
  })

  it.each<[string, (s: ReturnType<typeof setup>) => void]>([
    ['closed', (s) => s.store.close(KEY, 'answered')],
    ['gone', (s) => s.store.resolve(KEY)]
  ])('a question that ends after a long sleep, before the next poll: the wait counts from then (%s)', async (_name, end) => {
    const s = setup()
    s.store.upsertExternal(ask())
    s.set([task()])
    await s.poller.pollOnce()
    s.tick(9 * H)
    end(s)
    s.tick(60)
    expect(await s.poller.pollOnce()).toEqual([])
    await pass(s, 2 * H - 300)
    expect(stuckKeys(s)).toEqual([])
    await pass(s, 300)
    expect(stuckKeys(s)).toEqual(['stuck:main:t1'])
  })

  it('the end of a question is known after a restart too, also when it was open before', async () => {
    const s = setup()
    const at = { now: 10_000 }
    const file = new StateFile(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'stuck-')), 'state.json'))
    const start = () => {
      const store = new InboxStore(file, () => at.now)
      return { ...s, store, poller: new StuckPoller(async () => [task()], store, () => at.now) }
    }
    start().store.upsertExternal(ask())
    at.now += 9 * H
    start().store.close(KEY, 'answered')
    at.now += 60
    const later = start()
    expect(await later.poller.pollOnce()).toEqual([])
    at.now += 2 * H
    expect(await later.poller.pollOnce()).toHaveLength(1)
  })

  it('what goes wrong after the question ended shows at once', async () => {
    const s = setup()
    s.store.upsertExternal(ask())
    await pass(s, H)
    s.store.close(KEY, 'answered')
    s.tick(600)
    s.set([task({ kind: 'repeated_failures', at: 10_000 + H + 600 })])
    expect(await s.poller.pollOnce()).toHaveLength(1)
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
