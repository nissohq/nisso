// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'
import { AuthManager, AuthRequiredError, ServerUnreachableError } from './auth'
import { EngineHttp, EngineHttpError } from './http'
import type { Tokens, TokenStore } from './token-store'

const NOW = 1_700_000_000_000
const base = 'http://127.0.0.1:9119'
const tok: Tokens = { accessToken: 'a1', refreshToken: 'r1', expiresAt: NOW / 1000 + 3600, provider: 'basic', userId: 'u1' }
function mkStore(): TokenStore {
  let cur: Tokens | null = tok
  return { load: () => cur, save: (t: Tokens) => { cur = t }, clear: () => { cur = null } } as unknown as TokenStore
}
const jsonRes = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const refreshBody = { access_token: 'a2', refresh_token: 'r2', token_type: 'Bearer', expires_at: NOW / 1000 + 9999, provider: 'basic', user_id: 'u1' }

function setup(f: ReturnType<typeof vi.fn>) {
  const store = mkStore()
  const auth = new AuthManager(base, store, f as never, () => NOW)
  return { auth, store, http: new EngineHttp(base, auth, f as never) }
}

describe('EngineHttp', () => {
  it('sends Authorization: Bearer, Accept, no Origin', async () => {
    const f = vi.fn().mockResolvedValue(jsonRes(200, { ok: 1 }))
    const { http } = setup(f)
    expect(await http.get('/api/x')).toEqual({ ok: 1 })
    const [url, init] = f.mock.calls[0]
    expect(url).toBe(`${base}/api/x`)
    expect(init.headers.Authorization).toBe('Bearer a1')
    expect(init.headers.Accept).toBe('application/json')
    expect(init.headers.Origin).toBeUndefined()
  })

  it('serializes query, skipping undefined', async () => {
    const f = vi.fn().mockResolvedValue(jsonRes(200, {}))
    const { http } = setup(f)
    await http.get('/api/s', { a: 'x y', b: 2, c: undefined, d: false })
    expect(f.mock.calls[0][0]).toBe(`${base}/api/s?a=x+y&b=2&d=false`)
  })

  it('send posts JSON body with content-type', async () => {
    const f = vi.fn().mockResolvedValue(jsonRes(200, { id: 1 }))
    const { http } = setup(f)
    await http.send('POST', '/api/y', { n: 1 })
    const init = f.mock.calls[0][1]
    expect(init.method).toBe('POST')
    expect(init.headers['Content-Type']).toBe('application/json')
    expect(init.body).toBe('{"n":1}')
  })

  it('retries once after refreshing on 401', async () => {
    const f = vi.fn()
      .mockResolvedValueOnce(jsonRes(401, { error: 'session_expired' }))
      .mockResolvedValueOnce(jsonRes(200, refreshBody))
      .mockResolvedValueOnce(jsonRes(200, { ok: true }))
    const { http } = setup(f)
    expect(await http.get('/api/x')).toEqual({ ok: true })
    expect(f).toHaveBeenCalledTimes(3)
    expect(f.mock.calls[1][0]).toBe(`${base}/auth/native/refresh`)
    expect(f.mock.calls[2][1].headers.Authorization).toBe('Bearer a2')
  })

  it('two 401s in a row → AuthRequiredError', async () => {
    const f = vi.fn()
      .mockResolvedValueOnce(jsonRes(401, {}))
      .mockResolvedValueOnce(jsonRes(200, refreshBody))
      .mockResolvedValueOnce(jsonRes(401, {}))
    const { http, auth, store } = setup(f)
    await expect(http.get('/api/x')).rejects.toBeInstanceOf(AuthRequiredError)
    expect(f).toHaveBeenCalledTimes(3)
    expect(auth.state).toBe('signed-out')
    expect(store.load()).toBeNull()
  })

  it('network error → ServerUnreachableError', async () => {
    const f = vi.fn().mockRejectedValue(new TypeError('fetch failed'))
    const { http } = setup(f)
    await expect(http.get('/api/x')).rejects.toBeInstanceOf(ServerUnreachableError)
  })

  it('non-2xx → EngineHttpError with status and body', async () => {
    const f = vi.fn().mockResolvedValue(new Response('nope', { status: 404 }))
    const { http } = setup(f)
    const e = (await http.get('/api/x').catch((x) => x)) as EngineHttpError
    expect(e).toBeInstanceOf(EngineHttpError)
    expect(e.status).toBe(404)
    expect(e.body).toBe('nope')
  })

  it('204 returns undefined', async () => {
    const f = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
    const { http } = setup(f)
    expect(await http.send('DELETE', '/api/x')).toBeUndefined()
  })

  it('wsTicket posts /api/auth/ws-ticket and returns ticket', async () => {
    const f = vi.fn().mockResolvedValue(jsonRes(200, { ticket: 'T', ttl_seconds: 30 }))
    const { http } = setup(f)
    expect(await http.wsTicket()).toBe('T')
    expect(f.mock.calls[0][0]).toBe(`${base}/api/auth/ws-ticket`)
    expect(f.mock.calls[0][1].method).toBe('POST')
  })

  it('wsAuth with a login is a fresh ticket', async () => {
    const f = vi.fn().mockResolvedValue(jsonRes(200, { ticket: 'T', ttl_seconds: 30 }))
    const { http } = setup(f)
    expect(await http.wsAuth()).toEqual({ ticket: 'T' })
  })
})

describe('EngineHttp.getBinary', () => {
  it('returns content type and bytes with bearer auth', async () => {
    const f = vi.fn().mockResolvedValue(new Response(Buffer.from('xyz'), { status: 200, headers: { 'content-type': 'image/png' } }))
    const { http } = setup(f)
    const r = await http.getBinary('/api/a/1', { board: 'main' })
    expect(r.contentType).toBe('image/png')
    expect(r.data.toString()).toBe('xyz')
    expect(f.mock.calls[0][0]).toBe(`${base}/api/a/1?board=main`)
    expect(f.mock.calls[0][1].headers.Authorization).toBe('Bearer a1')
  })

  it('retries once after a 401 like JSON requests', async () => {
    const f = vi
      .fn()
      .mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockResolvedValueOnce(jsonRes(200, refreshBody))
      .mockResolvedValueOnce(new Response('ok', { status: 200, headers: { 'content-type': 'image/jpeg' } }))
    const { http } = setup(f)
    expect((await http.getBinary('/api/a/1')).contentType).toBe('image/jpeg')
    expect(f).toHaveBeenCalledTimes(3)
  })

  it('throws EngineHttpError on non-ok', async () => {
    const f = vi.fn().mockResolvedValue(new Response('nope', { status: 404 }))
    const { http } = setup(f)
    await expect(http.getBinary('/api/a/1')).rejects.toBeInstanceOf(EngineHttpError)
  })

  describe('timeouts', () => {
    const hang = () => vi.fn((_u: string, _i?: RequestInit) => new Promise<Response>(() => {}))
    const stalledBody = () =>
      new Response(new ReadableStream({ start() {} }), { status: 200, headers: { 'content-type': 'image/png' } })

    it('defaults to 30 s', () => {
      const f = vi.fn()
      const store = mkStore()
      const auth = new AuthManager(base, store, f as never, () => NOW)
      expect((new EngineHttp(base, auth, f as never) as unknown as { timeoutMs: number }).timeoutMs).toBe(30_000)
    })

    it('a never-resolving request rejects with ServerUnreachableError and passes an abort signal', async () => {
      const f = hang()
      const store = mkStore()
      const auth = new AuthManager(base, store, f as never, () => NOW)
      const http = new EngineHttp(base, auth, f as never, 20)
      await expect(http.get('/api/x')).rejects.toBeInstanceOf(ServerUnreachableError)
      expect(f.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal)
      await expect(http.send('POST', '/api/y', {})).rejects.toBeInstanceOf(ServerUnreachableError)
      await expect(http.getBinary('/api/z')).rejects.toBeInstanceOf(ServerUnreachableError)
    })

    it('send can have a limit of its own', async () => {
      const auth = new AuthManager(base, mkStore(), vi.fn() as never, () => NOW)
      const short = new EngineHttp(base, auth, hang() as never, 60_000)
      await expect(short.send('POST', '/api/y', {}, undefined, 20)).rejects.toBeInstanceOf(ServerUnreachableError)
    })

    it('a stalled response body times out too (get and getBinary)', async () => {
      const f = vi.fn(async () => stalledBody())
      const store = mkStore()
      const auth = new AuthManager(base, store, f as never, () => NOW)
      const http = new EngineHttp(base, auth, f as never, 20)
      await expect(http.get('/api/x')).rejects.toBeInstanceOf(ServerUnreachableError)
      await expect(http.getBinary('/api/x')).rejects.toBeInstanceOf(ServerUnreachableError)
    })
  })
})

describe('noAuth (built-in loopback serve)', () => {
  it('noAuth AuthManager is signed-in and EngineHttp sends no Authorization header', async () => {
    const f = vi.fn().mockResolvedValue(jsonRes(200, { ok: 1 }))
    const empty = { load: () => null, save: () => undefined, clear: () => undefined } as unknown as TokenStore
    const auth = new AuthManager(base, empty, f as never, () => NOW, undefined, { noAuth: true })
    expect(auth.state).toBe('signed-in')
    expect(await auth.getAccessToken()).toBe('')
    await auth.forceRefresh()
    auth.signOut()
    expect(auth.state).toBe('signed-in')
    const http = new EngineHttp(base, auth, f as never)
    expect(await http.get('/api/x')).toEqual({ ok: 1 })
    const [, init] = f.mock.calls[0]
    expect(init.headers.Authorization).toBeUndefined()
    expect(init.headers.Accept).toBe('application/json')
  })
})

describe('static token (built-in serve)', () => {
  it('sends the engine token as Bearer, stays signed in and never refreshes', async () => {
    const f = vi.fn().mockResolvedValue(jsonRes(200, { ok: 1 }))
    const empty = { load: () => null, save: () => undefined, clear: () => undefined } as unknown as TokenStore
    const auth = new AuthManager(base, empty, f as never, () => NOW, undefined, { staticToken: 'tok123' })
    expect(auth.state).toBe('signed-in')
    await auth.forceRefresh()
    auth.signOut()
    expect(auth.state).toBe('signed-in')
    await new EngineHttp(base, auth, f as never).get('/api/x')
    expect(f).toHaveBeenCalledTimes(1)
    expect(f.mock.calls[0][1].headers.Authorization).toBe('Bearer tok123')
  })

  it('a WebSocket authenticates with ?token= (serve mints no ticket for it), a login with a ticket', async () => {
    const f = vi.fn().mockResolvedValue(jsonRes(200, { ticket: 'T' }))
    const empty = { load: () => null, save: () => undefined, clear: () => undefined } as unknown as TokenStore
    const auth = new AuthManager(base, empty, f as never, () => NOW, undefined, { staticToken: 'tok123' })
    expect(await new EngineHttp(base, auth, f as never).wsAuth()).toEqual({ token: 'tok123' })
    expect(f).not.toHaveBeenCalled()
  })
})
