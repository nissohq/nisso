// @vitest-environment node
import { describe, it, expect, afterEach, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { InboxItem } from '../shared/inbox'
import { BOARD_REFRESH_MS, wireBackground, type FeedLike, type PollerLike } from './background-wiring'
import { HOLD_S, InboxStore } from './inbox/store'
import { InboxTimers } from './inbox/timers'
import { StateFile } from './state-file'

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }) })

function mkStore(): InboxStore {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'wiring-'))
  dirs.push(d)
  return new InboxStore(new StateFile(path.join(d, 'state.json')), () => 5000)
}

class FakeAuth extends EventEmitter {
  forceRefresh = vi.fn(() => new Promise<void>((r) => setTimeout(r, 5)))
  constructor(public state: 'signed-in' | 'signed-out' | 'refreshing') { super() }
  set(s: 'signed-in' | 'signed-out' | 'refreshing') { this.state = s; this.emit('state', s) }
}

class FakeFeed extends EventEmitter implements FeedLike {
  start = vi.fn(async () => {})
  stop = vi.fn()
  addBoard = vi.fn()
  removeBoard = vi.fn()
  constructor(public getCursor: (b: string) => number | undefined, public onAuthRejected: () => Promise<void>) { super() }
}

class FakePoller extends EventEmitter implements PollerLike {
  pollOnce = vi.fn(async (): Promise<InboxItem[]> => [])
  start = vi.fn()
  stop = vi.fn()
}

const task = (id: string, title: string, assignee: string | null = 'vesper', block_kind: string | null = 'needs_input') => ({ id, title, assignee, block_kind })

type BoardFixture = { columns: { name: string; tasks: ReturnType<typeof task>[] }[]; latest_event_id: number; archived?: boolean }
function mkHttp(boards: Record<string, BoardFixture>) {
  return {
    boards,
    send: vi.fn(async (): Promise<any> => ({ ok: true })),
    get: vi.fn(async (p: string, q?: Record<string, unknown>): Promise<any> => {
      if (p === '/api/plugins/kanban/boards') {
        return {
          boards: [
            ...Object.entries(boards).map(([slug, b]) => ({ slug, archived: !!b.archived })),
            { slug: 'old', archived: true }
          ]
        }
      }
      if (p === '/api/plugins/kanban/board') return boards[String(q?.board)]
      const m = /^\/api\/plugins\/kanban\/tasks\/(.+)$/.exec(p)
      if (m) return { task: { id: m[1], title: `Task ${m[1]}`, assignee: 'bot' } }
      throw new Error(`unexpected ${p}`)
    })
  }
}

function setup(opts: { auth?: 'signed-in' | 'signed-out'; store?: InboxStore; http?: ReturnType<typeof mkHttp> } = {}) {
  const auth = new FakeAuth(opts.auth ?? 'signed-in')
  const store = opts.store ?? mkStore()
  const http = opts.http ?? mkHttp({
    main: {
      latest_event_id: 42,
      columns: [
        { name: 'todo', tasks: [task('t1', 'Todo')] },
        { name: 'blocked', tasks: [task('t2', 'Stuck'), task('t4', 'Kapu', 'nim', null), task('t5', 'Waits', 'nim', 'dependency')] },
        { name: 'review', tasks: [task('t3', 'To review', null)] }
      ]
    }
  })
  const feeds: FakeFeed[] = []
  const pollers: FakePoller[] = []
  const notify = vi.fn()
  const health: (string | undefined)[] = []
  const chatSockets: FakeChatSocket[] = []
  const order: string[] = []
  const chat = {
    attach: vi.fn((sock: EventEmitter, n: (items: InboxItem[], seen: boolean) => void) => {
      sock.on('event', () => {})
      sock.on('request', () => {})
      chat.notify = n
      order.push('attach')
    }),
    detach: vi.fn(() => {
      order.push('detach')
    }),
    notify: (_items: InboxItem[], _seen: boolean) => {}
  }
  const w = wireBackground({
    onFeedHealth: (h) => health.push(h),
    auth,
    http,
    store,
    createFeed: (getCursor, onAuthRejected) => {
      const f = new FakeFeed(getCursor, onAuthRejected)
      feeds.push(f)
      return f
    },
    createPoller: () => {
      const p = new FakePoller()
      pollers.push(p)
      return p
    },
    notify,
    createChatSocket: (onAuthRejected) => {
      const c = new FakeChatSocket(onAuthRejected, order)
      chatSockets.push(c)
      return c
    },
    chat
  })
  return { auth, store, http, feeds, pollers, notify, w, health, chatSockets, chat, order }
}

class FakeChatSocket extends EventEmitter {
  start = vi.fn(async () => {
    this.order.push(`start listeners=${this.listenerCount('event')},${this.listenerCount('request')}`)
  })
  stop = vi.fn(() => {
    this.order.push('stop')
  })
  call = vi.fn()
  reply = vi.fn()
  replyError = vi.fn()
  whenReady = vi.fn(async () => {})
  constructor(public onAuthRejected: () => Promise<void>, private order: string[]) { super() }
}

describe('wireBackground', () => {
  it('chat socket: created on signed-in, listeners attached before start, stopped on signed-out', async () => {
    const s = setup({ auth: 'signed-out' })
    await s.w.settled()
    expect(s.chatSockets).toHaveLength(0)
    s.auth.set('signed-in')
    await s.w.settled()
    expect(s.chatSockets).toHaveLength(1)
    expect(s.order).toEqual(['attach', 'start listeners=1,1'])
    s.auth.set('signed-out')
    expect(s.chatSockets[0].stop).toHaveBeenCalledTimes(1)
    expect(s.chat.detach).toHaveBeenCalledTimes(1)
    s.auth.set('signed-in')
    await s.w.settled()
    expect(s.chatSockets).toHaveLength(2)
    s.w.stop()
    expect(s.chatSockets[1].stop).toHaveBeenCalledTimes(1)
  })

  it('chat socket shares the single-flight forceRefresh; chat notify goes through the notify path', async () => {
    const s = setup()
    await s.w.settled()
    const a = s.chatSockets[0].onAuthRejected()
    const b = s.feeds[0].onAuthRejected()
    await Promise.all([a, b])
    expect(s.auth.forceRefresh).toHaveBeenCalledTimes(1)
    s.chat.notify([{ key: 'chat:s1:srq-1', kind: 'chat-approval', title: 'Chat', who: 'nim', at: 1, sessionId: 's1' }], false)
    expect(s.notify).toHaveBeenLastCalledWith([{ title: 'Waiting for approval', body: 'nim · Chat', key: 'chat:s1:srq-1', request: 'unseen' }])
    s.chat.notify([{ key: 'chat:s1:srq-3', kind: 'chat-approval', title: 'Chat', who: 'nim', at: 1, sessionId: 's1' }], true)
    expect(s.notify).toHaveBeenLastCalledWith([expect.objectContaining({ key: 'chat:s1:srq-3', request: 'seen' })])
    // a stale run's notify is ignored
    const stale = s.chat.notify
    s.auth.set('signed-out')
    s.auth.set('signed-in')
    s.notify.mockClear()
    stale([{ key: 'chat:s1:srq-2', kind: 'chat-approval', title: 'Chat', who: 'nim', at: 1 }], false)
    expect(s.notify).not.toHaveBeenCalled()
  })

  it('does nothing while signed out', async () => {
    const s = setup({ auth: 'signed-out' })
    await s.w.settled()
    expect(s.http.get).not.toHaveBeenCalled()
    expect(s.feeds).toHaveLength(0)
    expect(s.pollers).toHaveLength(0)
  })

  it('seeds review/blocked tasks without notifying and records the board cursor', async () => {
    const s = setup()
    await s.w.settled()
    expect(s.http.get).toHaveBeenCalledWith('/api/plugins/kanban/board', { board: 'main' })
    expect(s.http.get).not.toHaveBeenCalledWith('/api/plugins/kanban/board', { board: 'old' })
    expect(s.store.items().map((i) => [i.key, i.kind]).sort()).toEqual([
      ['kanban:main:t2', 'blocked'],
      ['kanban:main:t3', 'approval']
    ])
    expect(s.store.cursor('main')).toBe(42)
    expect(s.notify).not.toHaveBeenCalled()
    expect(s.feeds).toHaveLength(1)
    expect(s.feeds[0].start).toHaveBeenCalledTimes(1)
    expect(s.feeds[0].addBoard.mock.calls).toEqual([['main']])
    expect(s.feeds[0].getCursor('main')).toBe(42)
  })

  it('does not reseed a board that already has a cursor', async () => {
    const store = mkStore()
    await store.apply('main', [], 7, async () => ({ title: '', assignee: null }))
    const s = setup({ store })
    await s.w.settled()
    expect(s.http.get).not.toHaveBeenCalledWith('/api/plugins/kanban/board', expect.anything())
    expect(store.items()).toEqual([])
    expect(s.feeds[0].start).toHaveBeenCalled()
    expect(s.feeds[0].addBoard).toHaveBeenCalledWith('main')
  })

  it('polls cron right away even while seeding is failing; the feed waits', async () => {
    const http = mkHttp({})
    http.get.mockRejectedValueOnce(new Error('boom'))
    const s = setup({ http })
    await new Promise((r) => setTimeout(r, 0))
    expect(s.pollers[0].pollOnce).toHaveBeenCalled()
    expect(s.pollers[0].start).toHaveBeenCalled()
    expect(s.feeds[0].addBoard).not.toHaveBeenCalled()
    s.w.stop()
    await s.w.settled()
    expect(s.feeds[0].addBoard).not.toHaveBeenCalled()
    expect(s.feeds[0].stop).toHaveBeenCalled()
  })

  it('onFeedEvents listeners get every feed batch (board, events) and can unsubscribe', async () => {
    const s = setup()
    await s.w.settled()
    const cb = vi.fn()
    const off = s.w.onFeedEvents(cb)
    s.feeds[0].emit('events', 'main', [{ id: 1, task_id: 't1', kind: 'completed' }], 43)
    expect(cb).toHaveBeenCalledWith('main', [{ id: 1, task_id: 't1', kind: 'completed' }])
    off()
    s.feeds[0].emit('events', 'main', [], 44)
    expect(cb).toHaveBeenCalledTimes(1)
    await s.w.settled()
  })

  it('feed events -> notify with new items only, using the task lookup', async () => {
    const s = setup()
    await s.w.settled()
    s.feeds[0].emit('events', 'main', [
      { id: 43, task_id: 't3', run_id: null, kind: 'review_requested', payload: null, created_at: 6000, board: 'main' },
      { id: 44, task_id: 't9', run_id: null, kind: 'completed', payload: { summary: 'ok' }, created_at: 6001, board: 'main' },
      { id: 45, task_id: 't9', run_id: null, kind: 'commented', payload: null, created_at: 6002, board: 'main' }
    ], 45)
    await s.w.settled()
    expect(s.notify).toHaveBeenCalledTimes(1)
    expect(s.notify).toHaveBeenCalledWith([{ title: 'Done', body: 'bot · Task t9', key: 'kanban:main:t9' }])
    expect(s.store.items().find((i) => i.key === 'kanban:main:t9')).toMatchObject({ kind: 'done', title: 'Task t9', who: 'bot' })
    expect(s.http.get).toHaveBeenCalledWith('/api/plugins/kanban/tasks/t9', { board: 'main' })
    expect(s.store.cursor('main')).toBe(45)
  })

  it('does not call notify for an event batch that yields nothing new', async () => {
    const s = setup()
    await s.w.settled()
    s.feeds[0].emit('events', 'main', [
      { id: 43, task_id: 't9', run_id: null, kind: 'commented', payload: null, created_at: 6000, board: 'main' }
    ], 43)
    await s.w.settled()
    expect(s.notify).not.toHaveBeenCalled()
  })

  it('polls cron immediately, starts the poller, and notifies poller items', async () => {
    const s = setup()
    await s.w.settled()
    const p = s.pollers[0]
    expect(p.pollOnce).toHaveBeenCalledTimes(1)
    expect(p.start).toHaveBeenCalledTimes(1)
    const item: InboxItem = { key: 'cron:j:r', kind: 'cron', title: 'Daily', who: 'cron', at: 6000 }
    p.emit('items', [item])
    expect(s.notify).toHaveBeenCalledWith([{ title: 'Scheduled job ran', body: 'cron · Daily', key: 'cron:j:r' }])
  })

  it('a feed batch with more than 3 new items yields one summary notification', async () => {
    const s = setup()
    await s.w.settled()
    s.feeds[0].emit('events', 'main', [50, 51, 52, 53].map((id) => (
      { id, task_id: `n${id}`, run_id: null, kind: 'completed', payload: null, created_at: 6000, board: 'main' }
    )), 53)
    await s.w.settled()
    expect(s.notify).toHaveBeenCalledTimes(1)
    expect(s.notify).toHaveBeenCalledWith([{ title: 'Needs you', body: '4 new items waiting for you', key: null }])
  })

  it('a poller batch with more than 3 new items yields one summary notification', async () => {
    const s = setup()
    await s.w.settled()
    const items: InboxItem[] = [1, 2, 3, 4, 5].map((n) => ({ key: `cron:j:${n}`, kind: 'cron', title: 'Daily', who: 'cron', at: 6000 }))
    s.pollers[0].emit('items', items)
    expect(s.notify).toHaveBeenCalledWith([{ title: 'Needs you', body: '5 new items waiting for you', key: null }])
  })

  it('signed-out stops feed and poller; signed-in again restarts them', async () => {
    const s = setup()
    await s.w.settled()
    s.auth.set('signed-out')
    expect(s.feeds[0].stop).toHaveBeenCalled()
    expect(s.pollers[0].stop).toHaveBeenCalled()
    s.auth.set('signed-in')
    await s.w.settled()
    expect(s.feeds).toHaveLength(2)
    expect(s.feeds[1].start).toHaveBeenCalled()
    expect(s.pollers[1].start).toHaveBeenCalled()
  })

  it('refreshing -> signed-in does not restart a running feed', async () => {
    const s = setup()
    await s.w.settled()
    s.auth.set('refreshing')
    s.auth.set('signed-in')
    await s.w.settled()
    expect(s.feeds).toHaveLength(1)
    expect(s.feeds[0].stop).not.toHaveBeenCalled()
  })

  it('starts when auth transitions to signed-in later', async () => {
    const s = setup({ auth: 'signed-out' })
    s.auth.set('signed-in')
    await s.w.settled()
    expect(s.feeds).toHaveLength(1)
    expect(s.store.cursor('main')).toBe(42)
  })

  it('sign-out during seeding never adds a board to the feed', async () => {
    const s = setup()
    s.auth.set('signed-out')
    await s.w.settled()
    expect(s.feeds[0].addBoard).not.toHaveBeenCalled()
    expect(s.feeds[0].stop).toHaveBeenCalled()
    expect(s.pollers[0].stop).toHaveBeenCalled()
  })

  it('concurrent onAuthRejected -> single forceRefresh, errors swallowed', async () => {
    const s = setup()
    await s.w.settled()
    s.auth.forceRefresh.mockImplementationOnce(() => new Promise<void>((_r, rej) => setTimeout(() => rej(new Error('x')), 5)))
    const cb = s.feeds[0].onAuthRejected
    await Promise.all([cb(), cb(), cb()])
    expect(s.auth.forceRefresh).toHaveBeenCalledTimes(1)
    await cb()
    expect(s.auth.forceRefresh).toHaveBeenCalledTimes(2)
  })

  it('stop() stops everything and ignores later auth changes', async () => {
    const s = setup()
    await s.w.settled()
    s.w.stop()
    expect(s.feeds[0].stop).toHaveBeenCalled()
    expect(s.pollers[0].stop).toHaveBeenCalled()
    s.auth.set('signed-out')
    s.auth.set('signed-in')
    await s.w.settled()
    expect(s.feeds).toHaveLength(1)
  })
  describe('seed retry', () => {
    afterEach(() => { vi.useRealTimers() })

    function flakyHttp(failures: number) {
      const http = mkHttp({
        main: { latest_event_id: 42, columns: [{ name: 'review', tasks: [task('t3', 'To review')] }] }
      })
      const real = http.get.getMockImplementation()!
      let left = failures
      http.get.mockImplementation(async (p: string, q?: Record<string, unknown>) => {
        if (p === '/api/plugins/kanban/board' && left > 0) {
          left--
          throw new Error('down')
        }
        return real(p, q)
      })
      return http
    }
    const boardCalls = (http: ReturnType<typeof mkHttp>) =>
      http.get.mock.calls.filter((c) => c[0] === '/api/plugins/kanban/board').length

    it('retries a failed board seed with 5s, 10s, 30s, 60s, 60s backoff; the feed starts only after success', async () => {
      vi.useFakeTimers()
      const http = flakyHttp(5)
      const s = setup({ http })
      await vi.advanceTimersByTimeAsync(0)
      expect(boardCalls(http)).toBe(1)
      expect(s.pollers[0].start).toHaveBeenCalled()
      for (const [wait, calls] of [[4999, 1], [1, 2], [10_000, 3], [30_000, 4], [59_999, 4], [1, 5]] as const) {
        await vi.advanceTimersByTimeAsync(wait)
        expect(boardCalls(http)).toBe(calls)
        expect(s.feeds[0].addBoard).not.toHaveBeenCalled()
        expect(s.store.cursor('main')).toBeUndefined()
      }
      await vi.advanceTimersByTimeAsync(60_000)
      expect(boardCalls(http)).toBe(6)
      expect(s.store.items().map((i) => i.key)).toEqual(['kanban:main:t3'])
      expect(s.feeds).toHaveLength(1)
      expect(s.feeds[0].start).toHaveBeenCalledTimes(1)
      expect(s.feeds[0].addBoard.mock.calls).toEqual([['main']])
      expect(s.feeds[0].getCursor('main')).toBe(42)
      // No more seeding; the only later /board fetch is the 5-min reconcile of main's open item.
      await vi.advanceTimersByTimeAsync(300_000)
      expect(boardCalls(http)).toBe(7)
      expect(s.notify).not.toHaveBeenCalled()
    })

    it('seed fails, then succeeds on retry: feed starts after it at the seeded cursor and its events apply on top', async () => {
      vi.useFakeTimers()
      const http = flakyHttp(1)
      const s = setup({ http })
      await vi.advanceTimersByTimeAsync(0)
      expect(s.feeds[0].addBoard).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(5000)
      expect(s.feeds[0].addBoard).toHaveBeenCalledWith('main')
      expect(s.feeds[0].getCursor('main')).toBe(42)
      s.feeds[0].emit('events', 'main', [
        { id: 43, task_id: 't3', run_id: null, kind: 'completed', payload: null, created_at: 6000, board: 'main' }
      ], 43)
      await vi.advanceTimersByTimeAsync(0)
      expect(s.store.items().map((i) => [i.key, i.kind])).toEqual([['kanban:main:t3', 'done']])
      expect(s.store.cursor('main')).toBe(43)
      expect(s.notify).toHaveBeenCalledWith([{ title: 'Done', body: 'bot · Task t3', key: 'kanban:main:t3' }])
    })

    it('a board seeded on an earlier attempt is not refetched on retry', async () => {
      vi.useFakeTimers()
      const http = mkHttp({
        a: { latest_event_id: 1, columns: [] },
        b: { latest_event_id: 2, columns: [] }
      })
      const real = http.get.getMockImplementation()!
      let failB = 1
      http.get.mockImplementation(async (p: string, q?: Record<string, unknown>) => {
        if (p === '/api/plugins/kanban/board' && q?.board === 'b' && failB-- > 0) throw new Error('down')
        return real(p, q)
      })
      const s = setup({ http })
      await vi.advanceTimersByTimeAsync(5000)
      const calls = http.get.mock.calls.filter((c) => c[0] === '/api/plugins/kanban/board').map((c) => c[1]?.board)
      expect(calls).toEqual(['a', 'b', 'b'])
      expect(s.feeds[0].addBoard.mock.calls).toEqual([['a'], ['b']])
    })

    it('retries the board list too', async () => {
      vi.useFakeTimers()
      const http = flakyHttp(0)
      http.get.mockRejectedValueOnce(new Error('down'))
      const s = setup({ http })
      await vi.advanceTimersByTimeAsync(0)
      expect(boardCalls(http)).toBe(0)
      expect(s.feeds[0].addBoard).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(5000)
      expect(boardCalls(http)).toBe(1)
      expect(s.store.cursor('main')).toBe(42)
      expect(s.feeds[0].addBoard).toHaveBeenCalledWith('main')
    })

    it('signed-out and stop() cancel pending retries', async () => {
      vi.useFakeTimers()
      const http = flakyHttp(100)
      const s = setup({ http })
      await vi.advanceTimersByTimeAsync(0)
      s.auth.set('signed-out')
      await vi.advanceTimersByTimeAsync(600_000)
      expect(boardCalls(http)).toBe(1)
      expect(s.feeds[0].addBoard).not.toHaveBeenCalled()
      expect(s.pollers[0].stop).toHaveBeenCalled()

      const http2 = flakyHttp(100)
      const s2 = setup({ http: http2 })
      await vi.advanceTimersByTimeAsync(0)
      s2.w.stop()
      await vi.advanceTimersByTimeAsync(600_000)
      expect(boardCalls(http2)).toBe(1)
      expect(s2.feeds[0].addBoard).not.toHaveBeenCalled()
    })
  })

  describe('per-board readiness and board refresh', () => {
    afterEach(() => { vi.useRealTimers() })
    const ev = (id: number, task_id: string, kind: string, board: string) =>
      ({ id, task_id, run_id: null, kind, payload: null, created_at: 6000, board })

    it('one board failing does not block another board; its events arrive', async () => {
      vi.useFakeTimers()
      const http = mkHttp({ bad: { latest_event_id: 1, columns: [] }, good: { latest_event_id: 5, columns: [] } })
      const real = http.get.getMockImplementation()!
      http.get.mockImplementation(async (p: string, q?: Record<string, unknown>) => {
        if (p === '/api/plugins/kanban/board' && q?.board === 'bad') throw new Error('down')
        return real(p, q)
      })
      const s = setup({ http })
      await vi.advanceTimersByTimeAsync(0)
      expect(s.feeds[0].addBoard.mock.calls).toEqual([['good']])
      s.feeds[0].emit('events', 'good', [ev(6, 'g1', 'completed', 'good')], 6)
      await vi.advanceTimersByTimeAsync(0)
      expect(s.notify).toHaveBeenCalledWith([{ title: 'Done', body: 'bot · Task g1', key: 'kanban:good:g1' }])
      expect(s.store.cursor('bad')).toBeUndefined()
      s.w.stop()
    })

    it('a board created later is seeded and added on the 5-min refresh, and its events arrive', async () => {
      vi.useFakeTimers()
      const http = mkHttp({ main: { latest_event_id: 1, columns: [] } })
      const s = setup({ http })
      await vi.advanceTimersByTimeAsync(0)
      expect(s.feeds[0].addBoard.mock.calls).toEqual([['main']])
      http.boards.fresh = { latest_event_id: 70, columns: [{ name: 'review', tasks: [task('f1', 'Fresh')] }] }
      await vi.advanceTimersByTimeAsync(BOARD_REFRESH_MS - 1)
      expect(s.feeds[0].addBoard).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(s.feeds[0].addBoard.mock.calls).toEqual([['main'], ['fresh']])
      expect(s.store.cursor('fresh')).toBe(70)
      expect(s.store.items().map((i) => i.key)).toEqual(['kanban:fresh:f1'])
      expect(s.notify).not.toHaveBeenCalled()
      s.feeds[0].emit('events', 'fresh', [ev(71, 'f2', 'completed', 'fresh')], 71)
      await vi.advanceTimersByTimeAsync(0)
      expect(s.notify).toHaveBeenCalledWith([{ title: 'Done', body: 'bot · Task f2', key: 'kanban:fresh:f2' }])
      s.w.stop()
    })

    it('a board that the app has made is watched at once', async () => {
      vi.useFakeTimers()
      const http = mkHttp({ main: { latest_event_id: 1, columns: [] } })
      const s = setup({ http })
      await vi.advanceTimersByTimeAsync(0)
      http.boards.fresh = { latest_event_id: 0, columns: [] }
      s.w.boardMade()
      await vi.advanceTimersByTimeAsync(0)
      expect(s.feeds[0].addBoard.mock.calls).toEqual([['main'], ['fresh']])
      s.w.stop()
      http.boards.late = { latest_event_id: 0, columns: [] }
      s.w.boardMade()
      await vi.advanceTimersByTimeAsync(0)
      expect(s.feeds[0].addBoard).toHaveBeenCalledTimes(2)
    })

    it('an archived board is removed from the feed and its items resolved', async () => {
      vi.useFakeTimers()
      const http = mkHttp({
        main: { latest_event_id: 1, columns: [{ name: 'review', tasks: [task('m1', 'M')] }] },
        other: { latest_event_id: 1, columns: [{ name: 'blocked', tasks: [task('o1', 'O')] }] }
      })
      const s = setup({ http })
      await vi.advanceTimersByTimeAsync(0)
      expect(s.store.items()).toHaveLength(2)
      http.boards.main.archived = true
      await vi.advanceTimersByTimeAsync(BOARD_REFRESH_MS)
      expect(s.feeds[0].removeBoard.mock.calls).toEqual([['main']])
      expect(s.store.items().map((i) => i.key)).toEqual(['kanban:other:o1'])
      // a vanished board is treated the same
      delete http.boards.other
      await vi.advanceTimersByTimeAsync(BOARD_REFRESH_MS)
      expect(s.feeds[0].removeBoard.mock.calls).toEqual([['main'], ['other']])
      expect(s.store.items()).toEqual([])
      s.w.stop()
    })

    it('an archived board also loses its done/failed items', async () => {
      vi.useFakeTimers()
      const http = mkHttp({ main: { latest_event_id: 1, columns: [] } })
      const s = setup({ http })
      await vi.advanceTimersByTimeAsync(0)
      s.feeds[0].emit('events', 'main', [{ id: 2, task_id: 'd', run_id: null, kind: 'completed', payload: null, created_at: 6000, board: 'main' }], 2)
      await vi.advanceTimersByTimeAsync(0)
      expect(s.store.items().map((i) => i.kind)).toEqual(['done'])
      http.boards.main.archived = true
      await vi.advanceTimersByTimeAsync(BOARD_REFRESH_MS)
      expect(s.store.items()).toEqual([])
      s.w.stop()
    })

    it('the refresh reconciles open items against the board snapshot', async () => {
      vi.useFakeTimers()
      const http = mkHttp({
        main: { latest_event_id: 1, columns: [{ name: 'review', tasks: [task('a', 'A'), task('b', 'B')] }] }
      })
      const s = setup({ http })
      await vi.advanceTimersByTimeAsync(0)
      expect(s.store.items()).toHaveLength(2)
      // b was approved elsewhere and the feed missed it
      http.boards.main = { latest_event_id: 9, columns: [{ name: 'review', tasks: [task('a', 'A')] }, { name: 'done', tasks: [task('b', 'B')] }] }
      await vi.advanceTimersByTimeAsync(BOARD_REFRESH_MS)
      expect(s.store.items().map((i) => i.key)).toEqual(['kanban:main:a'])
      s.w.stop()
    })

    it('items of a board that vanished while the app was off are resolved at startup', async () => {
      const store = mkStore()
      store.seedOpen('gone', [{ id: 'x', title: 'X', assignee: null, status: 'review' }])
      await store.apply('gone', [{ id: 4, task_id: 'y', run_id: null, kind: 'completed', payload: null, created_at: 1, board: 'gone' }], 4, async () => ({ title: 'Y', assignee: null }))
      expect(store.items()).toHaveLength(2)
      const s = setup({ store })
      await s.w.settled()
      expect(store.items().some((i) => i.board === 'gone')).toBe(false)
      s.w.stop()
    })
  })

  describe('feed health', () => {
    afterEach(() => { vi.useRealTimers() })

    it('connecting while seeding, live once seeded and the feed is live, down after 60 s not live', async () => {
      vi.useFakeTimers()
      const http = mkHttp({ main: { latest_event_id: 1, columns: [] } })
      let fail = 1
      const real = http.get.getMockImplementation()!
      http.get.mockImplementation(async (p: string, q?: Record<string, unknown>) => {
        if (p === '/api/plugins/kanban/board' && fail-- > 0) throw new Error('down')
        return real(p, q)
      })
      const s = setup({ http })
      await vi.advanceTimersByTimeAsync(0)
      expect(s.w.feedHealth()).toBe('connecting')
      await vi.advanceTimersByTimeAsync(5000)
      expect(s.w.feedHealth()).toBe('live')
      s.feeds[0].emit('status', 'reconnecting')
      expect(s.w.feedHealth()).toBe('connecting')
      await vi.advanceTimersByTimeAsync(59_999)
      expect(s.w.feedHealth()).toBe('connecting')
      await vi.advanceTimersByTimeAsync(1)
      expect(s.w.feedHealth()).toBe('down')
      s.feeds[0].emit('status', 'live')
      expect(s.w.feedHealth()).toBe('live')
      s.auth.set('signed-out')
      expect(s.w.feedHealth()).toBeUndefined()
      expect(s.health).toEqual(['connecting', 'live', 'connecting', 'down', 'live', undefined])
      s.w.stop()
    })

    it('a board that never seeds turns health down after 60 s', async () => {
      vi.useFakeTimers()
      const http = mkHttp({ main: { latest_event_id: 1, columns: [] } })
      const real = http.get.getMockImplementation()!
      http.get.mockImplementation(async (p: string, q?: Record<string, unknown>) => {
        if (p === '/api/plugins/kanban/board') throw new Error('down')
        return real(p, q)
      })
      const s = setup({ http })
      await vi.advanceTimersByTimeAsync(59_000)
      expect(s.w.feedHealth()).toBe('connecting')
      await vi.advanceTimersByTimeAsync(1_000)
      expect(s.w.feedHealth()).toBe('down')
      s.w.stop()
    })
  })
})

describe('stuck poller and timers', () => {
  function wire(auth: FakeAuth) {
    const stuck = new FakePoller()
    const timers = { start: vi.fn(), stop: vi.fn() }
    const notify = vi.fn()
    const w = wireBackground({
      auth,
      http: mkHttp({ main: { latest_event_id: 1, columns: [] } }),
      store: mkStore(),
      createFeed: (g, r) => new FakeFeed(g, r),
      createPoller: () => new FakePoller(),
      createStuckPoller: () => stuck,
      createTimers: () => timers,
      notify
    })
    return { stuck, timers, notify, w }
  }

  it('starts and stops the stuck poller and timers with the feed', async () => {
    const auth = new FakeAuth('signed-out')
    const { stuck, timers, w } = wire(auth)
    expect(stuck.start).not.toHaveBeenCalled()
    auth.set('signed-in')
    expect(stuck.start).toHaveBeenCalledTimes(1)
    expect(timers.start).toHaveBeenCalledTimes(1)
    auth.set('signed-out')
    expect(stuck.stop).toHaveBeenCalledTimes(1)
    expect(timers.stop).toHaveBeenCalledTimes(1)
    w.stop()
  })

  it('the report waker runs with the feed, and looks at once after a wake', async () => {
    const auth = new FakeAuth('signed-out')
    const waker = { start: vi.fn(), stop: vi.fn(), pollOnce: vi.fn(async () => {}) }
    const w = wireBackground({
      auth,
      http: mkHttp({ main: { latest_event_id: 1, columns: [] } }),
      store: mkStore(),
      createFeed: (g, r) => new FakeFeed(g, r),
      createPoller: () => new FakePoller(),
      createReportWaker: () => waker,
      notify: vi.fn()
    })
    expect(waker.start).not.toHaveBeenCalled()
    auth.set('signed-in')
    expect(waker.start).toHaveBeenCalledTimes(1)
    await w.refresh()
    expect(waker.pollOnce).toHaveBeenCalledTimes(1)
    auth.set('signed-out')
    expect(waker.stop).toHaveBeenCalledTimes(1)
    w.stop()
  })

  it('the skill watcher starts and stops with the feed; its items never notify', async () => {
    const auth = new FakeAuth('signed-out')
    const sw = new FakePoller()
    const notify = vi.fn()
    const w = wireBackground({
      auth,
      http: mkHttp({ main: { latest_event_id: 1, columns: [] } }),
      store: mkStore(),
      createFeed: (g, r) => new FakeFeed(g, r),
      createPoller: () => new FakePoller(),
      createSkillWatcher: () => sw,
      notify
    })
    expect(sw.start).not.toHaveBeenCalled()
    auth.set('signed-in')
    expect(sw.start).toHaveBeenCalledTimes(1)
    sw.emit('items', [{ key: 'skill:mira:x', kind: 'skill', title: 'x', who: 'mira', at: 1 } as InboxItem])
    expect(notify).not.toHaveBeenCalled()
    auth.set('signed-out')
    expect(sw.stop).toHaveBeenCalledTimes(1)
    w.stop()
  })

  it('stuck items notify through planNotifications', async () => {
    const { stuck, notify, w } = wire(new FakeAuth('signed-in'))
    const item = { key: 'stuck:main:t1', kind: 'stuck', title: 'Task', who: 'ada', at: 1 } as InboxItem
    stuck.emit('items', [item])
    expect(notify).toHaveBeenCalledWith([{ title: 'Stuck task', body: 'ada · Task', key: 'stuck:main:t1' }])
    const many = [1, 2, 3, 4].map((n) => ({ ...item, key: `stuck:main:${n}` }))
    stuck.emit('items', many)
    expect(notify).toHaveBeenLastCalledWith([{ title: 'Needs you', body: '4 new items waiting for you', key: null }])
    w.stop()
  })

  it('no notification after halt', async () => {
    const auth = new FakeAuth('signed-in')
    const { stuck, notify, w } = wire(auth)
    auth.set('signed-out')
    stuck.emit('items', [{ key: 'k', kind: 'stuck', title: 'T', who: 'a', at: 1 } as InboxItem])
    expect(notify).not.toHaveBeenCalled()
    w.stop()
  })
})

describe('ready() / refresh() (fresh-data gate for the morning summary)', () => {
  function wire(auth: FakeAuth) {
    const cron = new FakePoller()
    const stuck = new FakePoller()
    const w = wireBackground({
      auth,
      http: mkHttp({ main: { latest_event_id: 1, columns: [] } }),
      store: mkStore(),
      createFeed: (g, r) => new FakeFeed(g, r),
      createPoller: () => cron,
      createStuckPoller: () => stuck,
      notify: vi.fn()
    })
    return { cron, stuck, w }
  }

  it('is false until the first cron and stuck polls are done and the boards are seeded', async () => {
    let release: () => void = () => {}
    const auth = new FakeAuth('signed-in')
    const cron = new FakePoller()
    cron.pollOnce.mockImplementation(() => new Promise<InboxItem[]>((r) => (release = () => r([]))))
    const w = wireBackground({
      auth,
      http: mkHttp({ main: { latest_event_id: 1, columns: [] } }),
      store: mkStore(),
      createFeed: (g, r) => new FakeFeed(g, r),
      createPoller: () => cron,
      createStuckPoller: () => new FakePoller(),
      notify: vi.fn()
    })
    await new Promise((r) => setTimeout(r, 10))
    expect(w.ready()).toBe(false)
    release()
    await w.settled()
    await new Promise((r) => setTimeout(r, 0))
    expect(w.ready()).toBe(true)
    w.stop()
    expect(w.ready()).toBe(false)
  })

  it('refresh() makes it false until both polls finish again', async () => {
    const { cron, stuck, w } = wire(new FakeAuth('signed-in'))
    await w.settled()
    await new Promise((r) => setTimeout(r, 0))
    expect(w.ready()).toBe(true)
    let release: () => void = () => {}
    cron.pollOnce.mockImplementation(() => new Promise<InboxItem[]>((r) => (release = () => r([]))))
    const p = w.refresh()
    expect(w.ready()).toBe(false)
    expect(stuck.pollOnce).toHaveBeenCalled()
    release()
    await p
    expect(w.ready()).toBe(true)
    w.stop()
  })
})

describe('held questions', () => {
  const KEY = 'kanban:main:t1'
  const asked = { id: 2, task_id: 't1', run_id: 1, kind: 'blocked', payload: { reason: 'Which one?', kind: null, nisso_question: true }, created_at: 4000, board: 'main' }

  /** A question that the app saw at 5000, and the timers of the real wiring with their clock in hand. */
  async function held(seenAt = 5000) {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'wiring-'))
    dirs.push(d)
    const clock = { t: seenAt }
    const counted: string[] = []
    const store = new InboxStore(new StateFile(path.join(d, 'state.json')), () => clock.t, (what) => counted.push(what))
    const http = mkHttp({ main: { latest_event_id: 1, columns: [] } })
    const auth = new FakeAuth('signed-in')
    const feed = new FakeFeed(() => undefined, async () => {})
    const notify = vi.fn()
    let timers!: InboxTimers
    const w = wireBackground({
      auth,
      http,
      store,
      createFeed: () => feed,
      createPoller: () => new FakePoller(),
      createTimers: (release) => (timers = new InboxTimers(store, notify, () => clock.t, release)),
      notify
    })
    await w.settled()
    feed.emit('events', 'main', [asked], 2)
    await w.settled()
    await vi.waitFor(() => expect(store.isHeld(KEY)).toBe(true))
    return { auth, clock, counted, store, http, feed, notify, w, tick: () => timers.tick() }
  }

  it('reaches the owner after 15 minutes: the engine is told, one item, one notification', async () => {
    const s = await held()
    s.clock.t = 5000 + HOLD_S - 1
    await s.tick()
    expect(s.http.send).not.toHaveBeenCalled()
    expect(s.notify).not.toHaveBeenCalled()
    s.clock.t = 5000 + HOLD_S
    await s.tick()
    await s.tick()
    expect(s.http.send).toHaveBeenCalledTimes(1)
    expect(s.http.send).toHaveBeenCalledWith('POST', '/api/plugins/kanban/nisso/question/with-owner', undefined, { board: 'main', task_id: 't1' })
    expect(s.store.items().map((i) => i.key)).toEqual([KEY])
    expect(s.notify).toHaveBeenCalledTimes(1)
    expect(s.notify.mock.calls[0][0]).toMatchObject([{ key: KEY }])
    expect(s.counted).toEqual(['asked', 'timedOut'])
    s.w.stop()
  })

  it('shows also when the engine cannot be told', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const s = await held()
    s.http.send.mockRejectedValue(new Error('404'))
    s.clock.t += HOLD_S
    await s.tick()
    expect(s.store.items()).toHaveLength(1)
    expect(s.notify).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalled()
    expect(s.counted).toEqual(['asked', 'timedOut'])
    warn.mockRestore()
    s.w.stop()
  })

  it('is taken back when the engine has no open question there any more', async () => {
    const s = await held()
    s.http.send.mockResolvedValue({ ok: false })
    s.clock.t += HOLD_S
    await s.tick()
    expect(s.store.items()).toEqual([])
    expect(s.notify).not.toHaveBeenCalled()
    expect(s.counted).toEqual(['asked', 'answeredByBot'])
    s.w.stop()
  })

  it('what happens to the task while the engine is asked wins', async () => {
    const s = await held()
    let answer!: (r: { ok: boolean }) => void
    s.http.send.mockReturnValue(new Promise((r) => (answer = r)))
    s.clock.t += HOLD_S
    const tick = s.tick()
    await vi.waitFor(() => expect(s.http.send).toHaveBeenCalled())
    // Answered, and the task went on to a review: the answer about the old question must not touch that item.
    s.feed.emit('events', 'main', [{ ...asked, id: 3, kind: 'unblocked', payload: null }, { ...asked, id: 4, kind: 'review_requested', payload: null }], 4)
    await vi.waitFor(() => expect(s.store.items()[0]?.kind).toBe('approval'))
    answer({ ok: false })
    await tick
    expect(s.store.items()).toMatchObject([{ key: KEY, kind: 'approval' }])
    expect(s.counted).toEqual(['asked', 'answeredByBot'])
    expect(s.notify).toHaveBeenCalledTimes(1)
    s.w.stop()
  })

  it.each([
    ['the request fails', () => Promise.reject(new Error('login expired'))],
    ['the engine answers', () => Promise.resolve({ ok: true })]
  ])('a sign-out while the engine is asked does not lose the notification: %s', async (_name, result) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const s = await held()
    let finish!: () => void
    s.http.send.mockImplementationOnce(() => new Promise<void>((r) => (finish = r)).then(result))
    s.clock.t += HOLD_S
    const tick = s.tick()
    await vi.waitFor(() => expect(s.http.send).toHaveBeenCalledTimes(1))
    s.auth.set('signed-out')
    finish()
    await tick
    expect(s.notify).not.toHaveBeenCalled()
    expect(s.store.items().map((i) => i.key)).toEqual([KEY])
    s.auth.set('signed-in')
    await s.tick()
    await s.tick()
    expect(s.http.send).toHaveBeenCalledTimes(2)
    expect(s.notify).toHaveBeenCalledTimes(1)
    expect(s.store.items().map((i) => i.key)).toEqual([KEY])
    expect(s.counted).toEqual(['asked', 'timedOut'])
    warn.mockRestore()
    s.w.stop()
  })

  it('a question asked days ago is not reminded of at once: that counts from when the owner got it', async () => {
    const DAY = 24 * 3600
    // Asked at 4000, seen by the app three days later.
    const s = await held(4000 + 3 * DAY)
    s.clock.t += HOLD_S
    await s.tick()
    expect(s.notify).toHaveBeenCalledTimes(1)
    s.clock.t += DAY - 1
    await s.tick()
    expect(s.notify).toHaveBeenCalledTimes(1)
    s.clock.t += 1
    await s.tick()
    expect(s.notify).toHaveBeenCalledTimes(2)
    s.w.stop()
  })

  it('nothing is released after a sign-out', async () => {
    const s = await held()
    s.auth.set('signed-out')
    s.clock.t += HOLD_S
    await s.tick()
    expect(s.store.isHeld(KEY)).toBe(true)
    expect(s.http.send).not.toHaveBeenCalled()
    s.w.stop()
  })
})
