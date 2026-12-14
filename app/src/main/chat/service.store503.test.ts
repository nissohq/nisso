// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { EngineHttpError } from '../engine-api/http'
import { decodeError } from '../../shared/i18n/errors'
import { ChatService, type ChatSocketLike } from './service'

const e503 = (detail: string) => new EngineHttpError(503, JSON.stringify({ detail }))
const NOT_INIT = e503("Session store is not initialized. Start this profile's gateway to initialize it.")
const BUSY = e503('Session store is busy')
const CORRUPT = e503('database disk image is malformed')

class FakeSocket extends EventEmitter implements ChatSocketLike {
  ready = true
  call = vi.fn(async (method: string, p: any) => {
    if (method === 'session.resume') return { session_id: 'rt1', session_key: p.session_id, running: false, open_requests: [] }
    throw new Error(`unexpected ${method}`)
  })
  reply = vi.fn()
  replyError = vi.fn()
  whenReady = vi.fn(async () => {})
}

const store = { items: () => [], upsertExternal: vi.fn(), resolve: vi.fn() }
const sleep = vi.fn(async () => {})

/** `fail(path)` returns the error a GET should throw, or undefined for the normal answer. */
function setup(fail: (path: string, n: number) => Error | undefined) {
  const counts: Record<string, number> = {}
  const http = {
    get: vi.fn(async (path: string): Promise<any> => {
      counts[path] = (counts[path] ?? 0) + 1
      const err = fail(path, counts[path])
      if (err) throw err
      if (path === '/api/sessions') return { sessions: [{ id: 'a', title: 'A', profile: 'default' }] }
      if (path === '/api/sessions/search') return { results: [{ session_id: 'a', title: 'A' }] }
      if (path === '/api/sessions/s1') return { id: 's1', source: 'gui', title: 'One' }
      if (path === '/api/sessions/s1/messages') return { messages: [{ id: 1, role: 'user', content: 'x' }], pagination: { returned: 1 } }
      throw new Error(`unexpected GET ${path}`)
    }),
    send: vi.fn()
  }
  const svc = new ChatService(http as any, store as any, { storeRetrySleep: sleep })
  svc.attach(new FakeSocket(), vi.fn())
  return { svc, http, counts }
}

const code = (e: unknown) => decodeError(e)?.code

describe('ChatService and the sessions-store 503', () => {
  it('list, not initialized: an empty list with the starting state (sessions() stays an array)', async () => {
    const { svc } = setup((p) => (p === '/api/sessions' ? NOT_INIT : undefined))
    expect(await svc.sessionsPage({})).toEqual({ sessions: [], state: 'starting' })
    expect(await svc.sessions({})).toEqual([])
  })

  it('list, busy: retried, then the soft busy state; sessions() asks to try again', async () => {
    const { svc, counts } = setup((p) => (p === '/api/sessions' ? BUSY : undefined))
    expect(await svc.sessionsPage({})).toEqual({ sessions: [], state: 'busy' })
    expect(counts['/api/sessions']).toBe(3)
    expect(code(await svc.sessions({}).catch((e) => e))).toBe('sessions.tryAgain')
  })

  it('list, busy once: the data after the retry', async () => {
    const { svc } = setup((p, n) => (p === '/api/sessions' && n === 1 ? BUSY : undefined))
    const r = await svc.sessionsPage({})
    expect(r.state).toBe('ready')
    expect(r.sessions.map((s) => s.id)).toEqual(['a'])
  })

  it('search, not initialized: empty and starting too', async () => {
    const { svc } = setup((p) => (p === '/api/sessions/search' ? NOT_INIT : undefined))
    expect(await svc.sessionsPage({ q: 'x' })).toEqual({ sessions: [], state: 'starting' })
  })

  it('list, corrupt: a localized error that points to repair', async () => {
    const { svc } = setup((p) => (p === '/api/sessions' ? CORRUPT : undefined))
    expect(code(await svc.sessionsPage({}).catch((e) => e))).toBe('sessions.storeCorrupt')
    expect(code(await svc.sessions({}).catch((e) => e))).toBe('sessions.storeCorrupt')
  })

  it('open: a transcript 503 (not initialized, then busy) is retried and the real rows come back', async () => {
    const { svc } = setup((p, n) => (p === '/api/sessions/s1/messages' && n <= 2 ? (n === 1 ? NOT_INIT : BUSY) : undefined))
    const o = await svc.open('s1', 'default')
    expect(o.rows.map((r) => r.id)).toEqual([1])
  })

  it('open: the session meta 503 is retried as well', async () => {
    const { svc } = setup((p, n) => (p === '/api/sessions/s1' && n === 1 ? NOT_INIT : undefined))
    expect((await svc.open('s1', 'default')).rows).toHaveLength(1)
  })

  it('open: a 503 that lasts fails with "the engine is still starting", never an empty transcript', async () => {
    const { svc } = setup((p) => (p === '/api/sessions/s1/messages' ? NOT_INIT : undefined))
    expect(code(await svc.open('s1', 'default').catch((e) => e))).toBe('chat.engineStarting')
  })

  it('open: corrupt fails at once with the repair message', async () => {
    const { svc, counts } = setup((p) => (p === '/api/sessions/s1/messages' ? CORRUPT : undefined))
    expect(code(await svc.open('s1', 'default').catch((e) => e))).toBe('sessions.storeCorrupt')
    expect(counts['/api/sessions/s1/messages']).toBe(1)
  })

  it('other HTTP errors keep their old message', async () => {
    const { svc } = setup((p) => (p === '/api/sessions' ? new EngineHttpError(500, '') : undefined))
    expect(code(await svc.sessions({}).catch((e) => e))).toBe('chat.engineStatus')
  })
})
