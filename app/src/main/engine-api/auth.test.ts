// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'
import { AuthManager, AuthRequiredError, ServerUnreachableError } from './auth'
import type { Tokens, TokenStore } from './token-store'

const NOW = 1_700_000_000_000
const base = 'http://127.0.0.1:9119'

function mkTokens(over: Partial<Tokens> = {}): Tokens {
  return { accessToken: 'a1', refreshToken: 'r1', expiresAt: NOW / 1000 + 3600, provider: 'basic', userId: 'u1', ...over }
}
function mkStore(initial: Tokens | null) {
  let cur = initial
  return {
    load: vi.fn(() => cur),
    save: vi.fn((t: Tokens) => { cur = t }),
    clear: vi.fn(() => { cur = null })
  } as unknown as TokenStore & { save: ReturnType<typeof vi.fn>; clear: ReturnType<typeof vi.fn> }
}
const payload = (over = {}) => ({
  access_token: 'a2', refresh_token: 'r2', token_type: 'Bearer',
  expires_at: NOW / 1000 + 43200, provider: 'basic', user_id: 'u1', ...over
})
const jsonRes = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

describe('AuthManager', () => {
  it('getAccessToken returns stored token when not near expiry', async () => {
    const f = vi.fn()
    const auth = new AuthManager(base, mkStore(mkTokens()), f as never, () => NOW)
    expect(await auth.getAccessToken()).toBe('a1')
    expect(f).not.toHaveBeenCalled()
    expect(auth.state).toBe('signed-in')
  })

  it('throws AuthRequiredError without a token', async () => {
    const auth = new AuthManager(base, mkStore(null), vi.fn() as never, () => NOW)
    expect(auth.state).toBe('signed-out')
    await expect(auth.getAccessToken()).rejects.toBeInstanceOf(AuthRequiredError)
  })

  it('refreshes 60s before expiry', async () => {
    const store = mkStore(mkTokens({ expiresAt: NOW / 1000 + 59 }))
    const f = vi.fn().mockResolvedValue(jsonRes(200, payload()))
    const auth = new AuthManager(base, store, f as never, () => NOW)
    expect(await auth.getAccessToken()).toBe('a2')
    expect(f).toHaveBeenCalledTimes(1)
    const [url, init] = f.mock.calls[0]
    expect(url).toBe(`${base}/auth/native/refresh`)
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body)).toEqual({ refresh_token: 'r1', provider: 'basic' })
    expect(store.save).toHaveBeenCalledWith({
      accessToken: 'a2', refreshToken: 'r2', expiresAt: NOW / 1000 + 43200, provider: 'basic', userId: 'u1'
    })
    expect(auth.state).toBe('signed-in')
  })

  it('concurrent getAccessToken calls share one refresh', async () => {
    const f = vi.fn().mockResolvedValue(jsonRes(200, payload()))
    const auth = new AuthManager(base, mkStore(mkTokens({ expiresAt: NOW / 1000 + 10 })), f as never, () => NOW)
    const r = await Promise.all([auth.getAccessToken(), auth.getAccessToken(), auth.getAccessToken()])
    expect(r).toEqual(['a2', 'a2', 'a2'])
    expect(f).toHaveBeenCalledTimes(1)
  })

  it('refresh 401 session_expired → signed-out, store cleared, AuthRequiredError', async () => {
    const store = mkStore(mkTokens({ expiresAt: NOW / 1000 + 10 }))
    const f = vi.fn().mockResolvedValue(jsonRes(401, { error: 'session_expired' }))
    const auth = new AuthManager(base, store, f as never, () => NOW)
    await expect(auth.getAccessToken()).rejects.toBeInstanceOf(AuthRequiredError)
    expect(auth.state).toBe('signed-out')
    expect(store.clear).toHaveBeenCalled()
  })

  it('refresh 503 → ServerUnreachableError, tokens kept', async () => {
    const store = mkStore(mkTokens({ expiresAt: NOW / 1000 + 10 }))
    const f = vi.fn().mockResolvedValue(jsonRes(503, { error: 'idp_unreachable' }))
    const auth = new AuthManager(base, store, f as never, () => NOW)
    await expect(auth.getAccessToken()).rejects.toBeInstanceOf(ServerUnreachableError)
    expect(store.clear).not.toHaveBeenCalled()
    expect(auth.state).toBe('signed-in')
  })

  it('refresh network error → ServerUnreachableError, tokens kept', async () => {
    const store = mkStore(mkTokens({ expiresAt: NOW / 1000 + 10 }))
    const f = vi.fn().mockRejectedValue(new TypeError('fetch failed'))
    const auth = new AuthManager(base, store, f as never, () => NOW)
    await expect(auth.forceRefresh()).rejects.toBeInstanceOf(ServerUnreachableError)
    expect(store.clear).not.toHaveBeenCalled()
    expect(auth.state).toBe('signed-in')
  })

  it('acceptTokenResponse validates, saves and signs in; emits state', () => {
    const store = mkStore(null)
    const auth = new AuthManager(base, store, vi.fn() as never, () => NOW)
    const states: string[] = []
    auth.on('state', (s) => states.push(s))
    auth.acceptTokenResponse(payload())
    expect(store.save).toHaveBeenCalledOnce()
    expect(auth.state).toBe('signed-in')
    expect(states).toEqual(['signed-in'])
    expect(() => auth.acceptTokenResponse({ access_token: 'x' })).toThrow()
    expect(() => auth.acceptTokenResponse(null)).toThrow()
    expect(() => auth.acceptTokenResponse(payload({ expires_at: 'soon' }))).toThrow()
  })

  it('signOut during a pending refresh stays signed-out', async () => {
    const store = mkStore(mkTokens({ expiresAt: NOW / 1000 + 10 }))
    let resolve!: (r: Response) => void
    const f = vi.fn().mockReturnValue(new Promise<Response>((r) => { resolve = r }))
    const auth = new AuthManager(base, store, f as never, () => NOW)
    const p = auth.forceRefresh().catch((e) => e)
    auth.signOut()
    resolve(jsonRes(200, payload()))
    expect(await p).toBeInstanceOf(AuthRequiredError)
    expect(auth.state).toBe('signed-out')
    expect(store.load()).toBeNull()
  })

  it('signOut clears store and state', () => {
    const store = mkStore(mkTokens())
    const auth = new AuthManager(base, store, vi.fn() as never, () => NOW)
    auth.signOut()
    expect(store.clear).toHaveBeenCalled()
    expect(auth.state).toBe('signed-out')
  })

  it('refresh that never answers times out (15 s default) -> ServerUnreachableError, tokens kept', async () => {
    const store = mkStore(mkTokens({ expiresAt: NOW / 1000 + 10 }))
    const f = vi.fn((_u: string, _i?: RequestInit) => new Promise<Response>(() => {}))
    const auth = new AuthManager(base, store, f as never, () => NOW, 20)
    await expect(auth.forceRefresh()).rejects.toBeInstanceOf(ServerUnreachableError)
    expect(f.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal)
    expect(store.clear).not.toHaveBeenCalled()
    expect(auth.state).toBe('signed-in')
    expect((new AuthManager(base, store, f as never) as unknown as { timeoutMs: number }).timeoutMs).toBe(15_000)
  })

  it('refresh whose body stalls times out too', async () => {
    const store = mkStore(mkTokens({ expiresAt: NOW / 1000 + 10 }))
    const f = vi.fn(async () => new Response(new ReadableStream({ start() {} }), { status: 200 }))
    const auth = new AuthManager(base, store, f as never, () => NOW, 20)
    await expect(auth.forceRefresh()).rejects.toBeInstanceOf(ServerUnreachableError)
    expect(auth.state).toBe('signed-in')
  })

  it.each([400, 403, 422])('refresh %i is treated like session_expired (sign out)', async (status) => {
    const store = mkStore(mkTokens({ expiresAt: NOW / 1000 + 10 }))
    const f = vi.fn().mockResolvedValue(jsonRes(status, { detail: 'invalid_grant' }))
    const auth = new AuthManager(base, store, f as never, () => NOW)
    await expect(auth.forceRefresh()).rejects.toBeInstanceOf(AuthRequiredError)
    expect(auth.state).toBe('signed-out')
    expect(store.clear).toHaveBeenCalled()
  })

  it.each([429, 500, 502])('refresh %i keeps the session', async (status) => {
    const store = mkStore(mkTokens({ expiresAt: NOW / 1000 + 10 }))
    const f = vi.fn().mockResolvedValue(jsonRes(status, {}))
    const auth = new AuthManager(base, store, f as never, () => NOW)
    await expect(auth.forceRefresh()).rejects.toBeInstanceOf(ServerUnreachableError)
    expect(store.clear).not.toHaveBeenCalled()
    expect(auth.state).toBe('signed-in')
  })
})
