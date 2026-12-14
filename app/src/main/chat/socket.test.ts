// @vitest-environment node
import { describe, it, expect, afterEach, vi } from 'vitest'
import { WebSocketServer, type WebSocket } from 'ws'
import type { AddressInfo } from 'node:net'
import { EngineHttpError, type EngineHttp } from '../engine-api/http'
import { ChatSocket, RpcError, SocketClosedError } from './socket'

interface Conn {
  url: URL
  ws: WebSocket
  origin: string | undefined
  got: any[]
}

let wss: WebSocketServer
let conns: Conn[]
let sockets: ChatSocket[]
let tickets: number
let authority: boolean | undefined
let answerPings: boolean
let failCaps = false
let onMsg: (c: Conn, m: any) => void

const frame = (o: unknown): string => JSON.stringify({ jsonrpc: '2.0', ...(o as object) })
const readyFrame = (): string =>
  frame({ method: 'event', params: { type: 'gateway.ready', payload: authority === undefined ? {} : { session_authority: authority } } })

async function startServer(): Promise<string> {
  conns = []
  sockets = []
  tickets = 0
  authority = undefined
  answerPings = true
  onMsg = () => {}
  wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  wss.on('connection', (ws, req) => {
    const c: Conn = { url: new URL(req.url!, 'http://x'), ws, origin: req.headers.origin, got: [] }
    conns.push(c)
    ws.on('message', (d) => {
      for (const line of d.toString().split('\n')) {
        if (!line.trim()) continue
        const m = JSON.parse(line)
        c.got.push(m)
        if (m.method === 'client.capabilities')
          ws.send(frame(failCaps ? { id: m.id, error: { code: -32602, message: 'bad caps' } } : { id: m.id, result: { ok: true } }))
        else if (m.method === 'gateway.ping') {
          if (answerPings) ws.send(frame({ id: m.id, result: { pong: true } }))
        } else onMsg(c, m)
      }
    })
    ws.send(readyFrame())
  })
  await new Promise((r) => wss.once('listening', r))
  return `http://127.0.0.1:${(wss.address() as AddressInfo).port}`
}

function mkHttp(): EngineHttp {
  return { wsAuth(this: { wsTicket(): Promise<string> }) { return this.wsTicket().then((ticket) => ({ ticket })) }, wsTicket: async () => `t${++tickets}` } as unknown as EngineHttp
}

function mk(base: string, opts = {}): ChatSocket {
  const s = new ChatSocket(base, mkHttp(), { backoffMs: [10, 20], pingMs: 5000, ...opts })
  sockets.push(s)
  return s
}

const until = async (cond: () => boolean, ms = 3000): Promise<void> => {
  const t = Date.now()
  while (!cond()) {
    if (Date.now() - t > ms) throw new Error('timeout waiting for condition')
    await new Promise((r) => setTimeout(r, 5))
  }
}

const once = <T = unknown>(s: ChatSocket, ev: string): Promise<T> => new Promise((r) => s.once(ev, r as never))

afterEach(async () => {
  for (const s of sockets) s.stop()
  for (const c of wss.clients) c.terminate()
  await new Promise((r) => wss.close(r))
  vi.restoreAllMocks()
})

describe('ChatSocket', () => {
  it('sends client.capabilities after gateway.ready', async () => {
    const s = mk(await startServer())
    const ready = once<Record<string, unknown>>(s, 'ready')
    await s.start()
    await ready
    await until(() => conns[0]?.got.some((m) => m.method === 'client.capabilities'))
    const cap = conns[0].got.find((m) => m.method === 'client.capabilities')
    expect(cap).toMatchObject({ jsonrpc: '2.0', params: { server_requests: true } })
    expect(typeof cap.id).toBe('number')
    expect(conns[0].url.pathname).toBe('/api/ws')
    expect(conns[0].url.searchParams.get('ticket')).toBe('t1')
    expect(conns[0].origin).toBeUndefined()
  })

  it('logs a console.error when client.capabilities fails', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    failCaps = true
    try {
      const s = mk(await startServer())
      const ready = once(s, 'ready')
      await s.start()
      await ready
      await until(() => err.mock.calls.some((c) => String(c[0]).includes('client.capabilities')))
    } finally {
      failCaps = false
      err.mockRestore()
    }
  })

  it('call resolves by id and rejects RpcError with code/data', async () => {
    const s = mk(await startServer())
    onMsg = (c, m) => {
      if (m.method === 'a') c.ws.send(frame({ id: m.id, result: { v: 1 } }))
      if (m.method === 'b') c.ws.send(frame({ id: m.id, error: { code: 4007, message: 'nope', data: { x: 1 } } }))
    }
    const ready = once(s, 'ready')
    await s.start()
    await ready
    const [r, e] = await Promise.all([s.call<{ v: number }>('a', {}), s.call('b', {}).catch((x) => x)])
    expect(r).toEqual({ v: 1 })
    expect(e).toBeInstanceOf(RpcError)
    expect(e).toMatchObject({ code: 4007, message: 'nope', data: { x: 1 } })
    const ids = conns[0].got.filter((m) => m.method === 'a' || m.method === 'b').map((m) => m.id)
    expect(ids[1]).toBeGreaterThan(ids[0])
  })

  it('call times out with RpcError -32000 and drops the pending entry', async () => {
    const s = mk(await startServer())
    const ready = once(s, 'ready')
    await s.start()
    await ready
    const e = await s.call('silent', {}, 30).catch((x) => x)
    expect(e).toBeInstanceOf(RpcError)
    expect(e).toMatchObject({ code: -32000, message: 'timeout' })
    expect((s as any).pending.size).toBe(0)
    // a late response must not throw
    const late = conns[0].got.find((m) => m.method === 'silent')
    conns[0].ws.send(frame({ id: late.id, result: {} }))
    await new Promise((r) => setTimeout(r, 20))
  })

  it('pending calls reject with SocketClosedError on close', async () => {
    const s = mk(await startServer(), { backoffMs: [500] })
    const ready = once(s, 'ready')
    await s.start()
    await ready
    const p = s.call('silent', {}).catch((x) => x)
    await until(() => conns[0].got.some((m) => m.method === 'silent'))
    conns[0].ws.close(1011)
    expect(await p).toBeInstanceOf(SocketClosedError)
    await expect(s.call('later', {})).rejects.toBeInstanceOf(SocketClosedError)
  })

  it('stop() rejects pending calls with SocketClosedError', async () => {
    const s = mk(await startServer())
    const ready = once(s, 'ready')
    await s.start()
    await ready
    const p = s.call('silent', {}).catch((x) => x)
    await until(() => conns[0].got.some((m) => m.method === 'silent'))
    s.stop()
    expect(await p).toBeInstanceOf(SocketClosedError)
  })

  it('emits server requests and reply() sends {jsonrpc,id,result}', async () => {
    const s = mk(await startServer())
    const reqs: any[] = []
    s.on('request', (r) => reqs.push(r))
    const ready = once(s, 'ready')
    await s.start()
    await ready
    conns[0].ws.send(frame({ id: 'srq-1', method: 'approval', params: { command: 'ls' } }))
    await until(() => reqs.length === 1)
    expect(reqs[0]).toEqual({ id: 'srq-1', method: 'approval', params: { command: 'ls' } })
    s.reply('srq-1', { choice: 'once' })
    await until(() => conns[0].got.some((m) => m.id === 'srq-1'))
    expect(conns[0].got.find((m) => m.id === 'srq-1')).toEqual({ jsonrpc: '2.0', id: 'srq-1', result: { choice: 'once' } })
  })

  it('replyError() answers a server request with a JSON-RPC error', async () => {
    const s = mk(await startServer())
    s.on('request', () => {})
    const ready = once(s, 'ready')
    await s.start()
    await ready
    s.replyError('srq-9', 4404, 'not shown')
    await until(() => conns[0].got.some((m) => m.id === 'srq-9'))
    expect(conns[0].got.find((m) => m.id === 'srq-9')).toEqual({ jsonrpc: '2.0', id: 'srq-9', error: { code: 4404, message: 'not shown' } })
  })

  it('emits events and handles several newline-delimited objects per message, ignoring bad lines', async () => {
    const s = mk(await startServer())
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const evs: any[] = []
    s.on('event', (e) => evs.push(e))
    const ready = once(s, 'ready')
    await s.start()
    await ready
    const ev = (type: string, seq: number): string =>
      frame({ method: 'event', params: { type, session_id: 'r1', payload: { n: seq }, seq } })
    conns[0].ws.send([ev('message.start', 1), '', 'not json', ev('message.delta', 2), '[1,2]'].join('\n'))
    await until(() => evs.length === 2)
    expect(evs[0]).toEqual({ type: 'message.start', session_id: 'r1', payload: { n: 1 }, seq: 1 })
    expect(evs[1].type).toBe('message.delta')
    expect(warn).toHaveBeenCalled()
    // consumer throwing must not break the socket
    s.on('event', () => {
      throw new Error('boom')
    })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    conns[0].ws.send(ev('message.delta', 3))
    await until(() => evs.length === 3)
    expect(await s.call('x', {}, 20).catch((e) => e)).toBeInstanceOf(RpcError)
  })

  it('unsupported when session_authority true', async () => {
    authority = undefined
    const base = await startServer()
    authority = true
    const s = mk(base)
    const statuses: string[] = []
    s.on('status', (x) => statuses.push(x))
    await s.start()
    await until(() => statuses.includes('unsupported'))
    await new Promise((r) => setTimeout(r, 80))
    expect(conns.every((c) => !c.got.some((m) => m.method === 'client.capabilities'))).toBe(true)
    expect(conns).toHaveLength(1)
    expect(await s.call('a', {}).catch((e) => e)).toMatchObject({ code: -32001, message: 'unsupported' })
  })

  it('reconnects with a fresh ticket and emits reconnected', async () => {
    const s = mk(await startServer())
    const statuses: string[] = []
    s.on('status', (x) => statuses.push(x))
    const reconnected = vi.fn()
    s.on('reconnected', reconnected)
    const ready = once(s, 'ready')
    await s.start()
    await ready
    expect(statuses.slice(0, 2)).toEqual(['connecting', 'live'])
    expect(reconnected).not.toHaveBeenCalled()
    conns[0].ws.terminate()
    await until(() => statuses.includes('reconnecting'))
    await expect(s.call('down', {})).rejects.toBeInstanceOf(SocketClosedError)
    await until(() => reconnected.mock.calls.length === 1)
    expect(conns).toHaveLength(2)
    expect(conns[1].url.searchParams.get('ticket')).toBe('t2')
    expect(statuses.at(-1)).toBe('live')
    // the frame is sent before 'reconnected' fires but may not have reached the server yet
    await until(() => conns[1].got.some((m) => m.method === 'client.capabilities'))
  })

  it('close 4401 calls onAuthRejected before reconnecting', async () => {
    const order: string[] = []
    const s = mk(await startServer(), {
      onAuthRejected: async () => {
        order.push('auth')
      }
    })
    s.on('reconnected', () => order.push('reconnected'))
    const ready = once(s, 'ready')
    await s.start()
    await ready
    conns[0].ws.close(4401)
    await until(() => order.includes('reconnected'))
    expect(order).toEqual(['auth', 'reconnected'])
  })

  it('pings with gateway.ping and keeps the connection while answered', async () => {
    const s = mk(await startServer(), { pingMs: 20 })
    const ready = once(s, 'ready')
    await s.start()
    await ready
    await until(() => conns[0].got.filter((m) => m.method === 'gateway.ping').length >= 4)
    expect(conns).toHaveLength(1)
  })

  it('missed pings force reconnect', async () => {
    const s = mk(await startServer(), { pingMs: 25 })
    answerPings = false
    const reconnected = vi.fn()
    s.on('reconnected', reconnected)
    const ready = once(s, 'ready')
    await s.start()
    await ready
    await until(() => conns.length >= 2)
    expect(conns[0].got.filter((m) => m.method === 'gateway.ping').length).toBeGreaterThanOrEqual(2)
    await until(() => reconnected.mock.calls.length >= 1)
  })

  it('whenReady waits for live (also across start) and rejects on timeout', async () => {
    const s = mk(await startServer())
    await expect(s.whenReady(20)).rejects.toThrow()
    const p = s.whenReady(2000)
    await s.start()
    await expect(p).resolves.toBeUndefined()
    await expect(s.whenReady(20)).resolves.toBeUndefined()
    s.stop()
    await expect(s.whenReady(20)).rejects.toThrow()
  })

  it('whenReady rejects when stopped while waiting', async () => {
    const s = mk(await startServer())
    const p = s.whenReady(5000).catch((e) => e)
    s.stop()
    expect(await p).toBeInstanceOf(Error)
  })

  it('a server request without a request listener is answered with -32601 no handler', async () => {
    const s = mk(await startServer())
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const ready = once(s, 'ready')
    await s.start()
    await ready
    conns[0].ws.send(frame({ id: 'srq-9', method: 'approval', params: {} }))
    await until(() => conns[0].got.some((m) => m.id === 'srq-9'))
    expect(conns[0].got.find((m) => m.id === 'srq-9')).toEqual({
      jsonrpc: '2.0',
      id: 'srq-9',
      error: { code: -32601, message: 'no handler' }
    })
    expect(warn).toHaveBeenCalled()
  })

  it('a stale attempt finishing late does not take over this.ws (prepare checks the generation)', async () => {
    const base = await startServer()
    const releases: (() => void)[] = []
    let n = 0
    const http = {
      wsAuth(this: { wsTicket(): Promise<string> }) { return this.wsTicket().then((ticket) => ({ ticket })) }, wsTicket: () => {
        const t = `t${++n}`
        return new Promise<string>((r) => releases.push(() => r(t)))
      }
    } as unknown as EngineHttp
    const s = new ChatSocket(base, http, { backoffMs: [10], pingMs: 5000 })
    sockets.push(s)
    void s.start()
    await until(() => releases.length === 1)
    s.stop()
    const live = new Promise((r) => s.on('status', (x) => x === 'live' && r(x)))
    void s.start()
    await until(() => releases.length === 2)
    releases[1]()
    await live
    const fresh = (s as any).ws
    releases[0]()
    await until(() => conns.length === 2)
    await new Promise((r) => setTimeout(r, 50))
    expect((s as any).ws).toBe(fresh)
    onMsg = (c, m) => c.ws.send(frame({ id: m.id, result: { ok: 1 } }))
    await expect(s.call('a', {}, 500)).resolves.toEqual({ ok: 1 })
  })

  it('a 401/403 ticket failure calls onAuthRejected, then backs off and reconnects', async () => {
    const base = await startServer()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let n = 0
    const http = {
      wsAuth(this: { wsTicket(): Promise<string> }) { return this.wsTicket().then((ticket) => ({ ticket })) }, wsTicket: async () => {
        if (++n === 1) throw new EngineHttpError(401, 'nope')
        return `t${n}`
      }
    } as unknown as EngineHttp
    const onAuthRejected = vi.fn(async () => {})
    const s = new ChatSocket(base, http, { backoffMs: [10], pingMs: 5000, onAuthRejected })
    sockets.push(s)
    const ready = once(s, 'ready')
    await s.start()
    await ready
    expect(onAuthRejected).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalled()
  })

  it('an upgrade rejected with 403 calls onAuthRejected', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let rejectNext = true
    wss = new WebSocketServer({
      host: '127.0.0.1',
      port: 0,
      verifyClient: (_info, cb) => {
        if (rejectNext) {
          rejectNext = false
          cb(false, 403)
        } else cb(true)
      }
    })
    conns = []
    sockets = []
    tickets = 0
    wss.on('connection', (ws) => ws.send(frame({ method: 'event', params: { type: 'gateway.ready', payload: {} } })))
    await new Promise((r) => wss.once('listening', r))
    const base = `http://127.0.0.1:${(wss.address() as AddressInfo).port}`
    const onAuthRejected = vi.fn(async () => {})
    const s = mk(base, { onAuthRejected })
    const ready = once(s, 'ready')
    await s.start()
    await ready
    expect(onAuthRejected).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalled()
  })

  it('stop() clears timers and stops reconnecting', async () => {
    const s = mk(await startServer(), { pingMs: 20 })
    const ready = once(s, 'ready')
    await s.start()
    await ready
    s.stop()
    await new Promise((r) => setTimeout(r, 100))
    expect(conns).toHaveLength(1)
    expect((s as any).pingTimer).toBeUndefined()
  })
})
