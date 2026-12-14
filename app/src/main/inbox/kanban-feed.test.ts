// @vitest-environment node
import { describe, it, expect, afterEach, vi } from 'vitest'
import { WebSocketServer, type WebSocket } from 'ws'
import type { AddressInfo } from 'node:net'
import http from 'node:http'
import { openEngineSocket } from '../engine-api/ws'
import type { EngineHttp } from '../engine-api/http'
import { KanbanFeed, type KanbanEvent } from './kanban-feed'

interface Conn { url: URL; ws: WebSocket; origin: string | undefined }

let wss: WebSocketServer
let conns: Conn[]
let feeds: KanbanFeed[]
let tickets: number
let boards: { slug: string; archived: boolean }[]
let latest: Record<string, number>
let boardCalls: string[]

async function startServer(): Promise<string> {
  conns = []
  feeds = []
  tickets = 0
  boardCalls = []
  boards = [{ slug: 'a', archived: false }, { slug: 'b', archived: false }, { slug: 'old', archived: true }]
  latest = { a: 7, b: 9 }
  wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  wss.on('connection', (ws, req) => {
    conns.push({ url: new URL(req.url!, 'http://x'), ws, origin: req.headers.origin })
  })
  await new Promise((r) => wss.once('listening', r))
  return `http://127.0.0.1:${(wss.address() as AddressInfo).port}`
}

function mkHttp(): EngineHttp {
  return {
    wsAuth(this: { wsTicket(): Promise<string> }) { return this.wsTicket().then((ticket) => ({ ticket })) }, wsTicket: async () => `t${++tickets}`,
    get: async (path: string, query?: Record<string, string>) => {
      if (path === '/api/plugins/kanban/boards') return { boards, current: 'a' }
      if (path === '/api/plugins/kanban/board') {
        boardCalls.push(query!.board)
        return { latest_event_id: latest[query!.board] }
      }
      throw new Error('unexpected ' + path)
    }
  } as unknown as EngineHttp
}

function mk(base: string, getCursor: (b: string) => number | undefined = () => undefined, opts = {}) {
  const f = new KanbanFeed(base, mkHttp(), getCursor, { backoffMs: [10, 20], boards: ['a', 'b'], ...opts })
  feeds.push(f)
  return f
}

const until = async (cond: () => boolean, ms = 10000) => {
  const t = Date.now()
  while (!cond()) {
    if (Date.now() - t > ms) throw new Error('timeout waiting for condition')
    await new Promise((r) => setTimeout(r, 5))
  }
}
const byBoard = (b: string) => conns.filter((c) => c.url.searchParams.get('board') === b)

afterEach(async () => {
  if (!wss) return
  feeds.forEach((f) => f.stop())
  wss.clients.forEach((c) => c.terminate())
  await new Promise((r) => wss.close(r))
})

describe('KanbanFeed', () => {
  it('opens one socket per given board with fresh ticket each (never fetches the board list)', async () => {
    const base = await startServer()
    const f = mk(base)
    await f.start()
    await until(() => conns.length === 2)
    expect(conns.map((c) => c.url.searchParams.get('board')).sort()).toEqual(['a', 'b'])
    expect(conns[0].url.pathname).toBe('/api/plugins/kanban/events')
    const t = conns.map((c) => c.url.searchParams.get('ticket'))
    expect(new Set(t).size).toBe(2)
    expect(t.every((x) => /^t\d+$/.test(x!))).toBe(true)
    expect(conns.every((c) => c.origin === undefined)).toBe(true)
    expect(boardCalls.sort()).toEqual(['a', 'b'])
  })

  it('uses stored cursor as since, else board latest_event_id', async () => {
    const base = await startServer()
    const f = mk(base, (b) => (b === 'a' ? 42 : undefined))
    await f.start()
    await until(() => conns.length === 2)
    expect(byBoard('a')[0].url.searchParams.get('since')).toBe('42')
    expect(byBoard('b')[0].url.searchParams.get('since')).toBe('9')
    expect(boardCalls).toEqual(['b'])
  })

  it('emits events tagged with board and cursor', async () => {
    const base = await startServer()
    const f = mk(base)
    const got: [string, KanbanEvent[], number][] = []
    f.on('events', (b, e, c) => got.push([b, e, c]))
    await f.start()
    await until(() => byBoard('a').length === 1)
    const ev = { id: 8, task_id: 't1', run_id: null, kind: 'completed', payload: { summary: 's' }, created_at: 1 }
    byBoard('a')[0].ws.send(JSON.stringify({ events: [ev], cursor: 8 }))
    await until(() => got.length === 1)
    expect(got[0]).toEqual(['a', [{ ...ev, board: 'a' }], 8])
  })

  it('reconnects from last cursor', async () => {
    const base = await startServer()
    const f = mk(base)
    const statuses: string[] = []
    f.on('status', (s) => statuses.push(s))
    await f.start()
    await until(() => byBoard('a').length === 1 && byBoard('b').length === 1)
    byBoard('a')[0].ws.send(JSON.stringify({ events: [{ id: 12, task_id: 't', run_id: 1, kind: 'x', payload: null, created_at: 1 }], cursor: 12 }))
    await until(() => statuses.includes('live'))
    await new Promise((r) => setTimeout(r, 30))
    byBoard('a')[0].ws.close()
    await until(() => byBoard('a').length === 2)
    expect(byBoard('a')[1].url.searchParams.get('since')).toBe('12')
    expect(statuses).toContain('reconnecting')
    await until(() => statuses[statuses.length - 1] === 'live')
  })

  it('close code 4401 triggers auth.forceRefresh before reconnect', async () => {
    const base = await startServer()
    const order: string[] = []
    const f = mk(base, () => undefined, {
      onAuthRejected: async () => {
        order.push('refresh')
      }
    })
    await f.start()
    await until(() => byBoard('a').length === 1)
    byBoard('a')[0].ws.close(4401, 'bad')
    await until(() => byBoard('a').length === 2)
    order.push('reconnected')
    expect(order).toEqual(['refresh', 'reconnected'])
  })

  it('stop() prevents further reconnects', async () => {
    const base = await startServer()
    const f = mk(base)
    await f.start()
    await until(() => conns.length === 2)
    f.stop()
    wss.clients.forEach((c) => c.close())
    await new Promise((r) => setTimeout(r, 80))
    expect(conns.length).toBe(2)
  })

  it('addBoard joins a board later; its events arrive', async () => {
    const base = await startServer()
    const f = mk(base, () => 1, { boards: ['a'] })
    const got: string[] = []
    f.on('events', (b) => got.push(b))
    await f.start()
    await until(() => byBoard('a').length === 1)
    expect(byBoard('b')).toHaveLength(0)
    f.addBoard('b')
    f.addBoard('b')
    await until(() => byBoard('b').length === 1)
    byBoard('b')[0].ws.send(JSON.stringify({ events: [{ id: 2, task_id: 't', run_id: null, kind: 'x', payload: null, created_at: 1 }], cursor: 2 }))
    await until(() => got.length === 1)
    expect(got).toEqual(['b'])
    expect(f.boards().sort()).toEqual(['a', 'b'])
  })

  it('addBoard before start() is queued until start()', async () => {
    const base = await startServer()
    const f = mk(base, () => 1, { boards: [] })
    f.addBoard('a')
    await new Promise((r) => setTimeout(r, 30))
    expect(conns).toHaveLength(0)
    await f.start()
    await until(() => byBoard('a').length === 1)
  })

  it('removeBoard closes the socket and never reconnects it', async () => {
    const base = await startServer()
    const f = mk(base, () => 1)
    await f.start()
    await until(() => conns.length === 2)
    f.removeBoard('a')
    await new Promise((r) => setTimeout(r, 80))
    expect(byBoard('a')).toHaveLength(1)
    expect(f.boards()).toEqual(['b'])
    expect(byBoard('b')).toHaveLength(1)
  })

  it('a board that keeps failing does not block another board', async () => {
    const base = await startServer()
    const http = mkHttp()
    const orig = http.get.bind(http)
    ;(http as unknown as { get: unknown }).get = async (p: string, q?: { board: string }) => {
      if (q?.board === 'a') throw new Error('down')
      return orig(p, q as never)
    }
    const f = new KanbanFeed(base, http, () => undefined, { backoffMs: [10, 20], boards: ['a', 'b'] })
    feeds.push(f)
    const got: string[] = []
    f.on('events', (b) => got.push(b))
    await f.start()
    await until(() => byBoard('b').length === 1)
    byBoard('b')[0].ws.send(JSON.stringify({ events: [{ id: 10, task_id: 't', run_id: null, kind: 'x', payload: null, created_at: 1 }], cursor: 10 }))
    await until(() => got.length === 1)
    expect(f.status()).toBe('reconnecting')
  })

  it('status: live with no boards, reconnecting while a board connects, live again after removing the bad one', async () => {
    const base = await startServer()
    const http = mkHttp()
    const orig = http.get.bind(http)
    ;(http as unknown as { get: unknown }).get = async (p: string, q?: { board: string }) => {
      if (q?.board === 'a') throw new Error('down')
      return orig(p, q as never)
    }
    const f = new KanbanFeed(base, http, () => undefined, { backoffMs: [10, 20], boards: [] })
    feeds.push(f)
    const statuses: string[] = []
    f.on('status', (s) => statuses.push(s))
    await f.start()
    expect(statuses).toEqual(['live'])
    f.addBoard('a')
    expect(statuses).toEqual(['live', 'reconnecting'])
    f.removeBoard('a')
    expect(statuses).toEqual(['live', 'reconnecting', 'live'])
  })

  it('survives malformed and non-array frames, and a throwing consumer still advances cursor', async () => {
    const base = await startServer()
    const f = mk(base)
    const got: number[] = []
    f.on('events', (_b, _e, c) => {
      got.push(c)
      if (c === 5) throw new Error('boom')
    })
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await f.start()
    await until(() => byBoard('a').length === 1)
    const ws = byBoard('a')[0].ws
    ws.send('null')
    ws.send('not json')
    ws.send(JSON.stringify({ events: 'nope', cursor: 3 }))
    ws.send(JSON.stringify({ events: [{ id: 5, task_id: 't', run_id: null, kind: 'x', payload: null, created_at: 1 }], cursor: 5 }))
    ws.send(JSON.stringify({ events: [{ id: 6, task_id: 't', run_id: null, kind: 'x', payload: null, created_at: 1 }], cursor: 6 }))
    await until(() => got.length === 2)
    expect(got).toEqual([5, 6])
    expect(errSpy).toHaveBeenCalled()
    ws.close()
    await until(() => byBoard('a').length === 2)
    expect(byBoard('a')[1].url.searchParams.get('since')).toBe('6')
    errSpy.mockRestore()
  })

  it('terminates and reconnects when no pong arrives after ping', async () => {
    const base = await startServer()
    const f = mk(base, () => 3, { pingMs: 20, pongTimeoutMs: 20 })
    await f.start()
    await until(() => byBoard('a').length === 1)
    // server socket never answers pings
    byBoard('a')[0].ws.pong = () => {}
    ;(byBoard('a')[0].ws as unknown as { _receiver: { removeAllListeners(e: string): void } })._receiver.removeAllListeners('ping')
    await until(() => byBoard('a').length >= 2)
    expect(byBoard('a')[1].url.searchParams.get('since')).toBe('3')
  })

  it('keeps answering pongs when healthy (no reconnect)', async () => {
    const base = await startServer()
    const f = mk(base, () => 3, { pingMs: 15, pongTimeoutMs: 400 })
    await f.start()
    await until(() => conns.length === 2)
    await new Promise((r) => setTimeout(r, 150))
    expect(conns.length).toBe(2)
  })

  it('resets backoff only after stable open or a frame', async () => {
    const base = await startServer()
    const f = mk(base, () => 1, { backoffMs: [10, 300], stableMs: 60 })
    await f.start()
    await until(() => byBoard('a').length === 1)
    // Assert the scheduled reconnect delays themselves (not wall-clock gaps): 10 (first step), 300 (not reset after a quick flap),
    // then 10 again once a connection stayed open past stableMs.
    const real = globalThis.setTimeout
    const delays: number[] = []
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
      if (ms === 10 || ms === 300) delays.push(ms)
      return real(fn, ms)
    }) as typeof setTimeout)
    try {
      // quick flap: close immediately -> attempt not reset -> next delay is 300
      byBoard('a')[0].ws.close()
      await until(() => byBoard('a').length === 2)
      byBoard('a')[1].ws.close()
      await until(() => byBoard('a').length === 3)
      expect(delays).toEqual([10, 300])
      // stay open past stableMs, then drop: delay back to first step
      await new Promise((r) => real(r, 120))
      byBoard('a')[2].ws.close()
      await until(() => byBoard('a').length === 4)
      expect(delays).toEqual([10, 300, 10])
    } finally {
      spy.mockRestore()
    }
  })
})

describe('openEngineSocket', () => {
  it('rejects without an uncaught error when the upgrade is refused', async () => {
    const srv = http.createServer()
    srv.on('upgrade', (_req, sock) => {
      sock.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n')
    })
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`
    const fakeHttp = { wsAuth(this: { wsTicket(): Promise<string> }) { return this.wsTicket().then((ticket) => ({ ticket })) }, wsTicket: async () => 't' } as unknown as EngineHttp
    await expect(openEngineSocket(base, '/x', { a: '1' }, fakeHttp)).rejects.toThrow(/401/)
    await new Promise((r) => setTimeout(r, 30))
    await new Promise((r) => srv.close(r))
  })
})
