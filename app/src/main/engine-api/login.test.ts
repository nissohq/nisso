// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'
import { runNativeLogin } from './login'
import { ServerUnreachableError, type AuthManager } from './auth'
import { tMain } from '../i18n'

const base = 'http://127.0.0.1:9119'
const payload = { access_token: 'a', refresh_token: 'r', token_type: 'Bearer', expires_at: 1, provider: 'basic', user_id: 'u' }

function mkAuth() {
  return { acceptTokenResponse: vi.fn() } as unknown as AuthManager & { acceptTokenResponse: ReturnType<typeof vi.fn> }
}

// Capture the authorize URL passed to openExternal.
function mkOpen() {
  let resolveUrl!: (u: URL) => void
  const urlP = new Promise<URL>((r) => (resolveUrl = r))
  const open = vi.fn(async (u: string) => resolveUrl(new URL(u)))
  return { open, urlP }
}

describe('runNativeLogin', () => {
  it('login builds authorize URL with S256, loopback redirect, state and provider=basic', async () => {
    const { open, urlP } = mkOpen()
    const p = runNativeLogin(base, mkAuth(), open, 5000)
    p.catch(() => {})
    const url = await urlP
    expect(url.origin + url.pathname).toBe(`${base}/auth/native/authorize`)
    const q = url.searchParams
    expect(q.get('code_challenge_method')).toBe('S256')
    expect(q.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(q.get('provider')).toBe('basic')
    expect(q.get('state')).toBeTruthy()
    expect(q.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/)
    // finish with an error so the server is closed
    await fetch(`${q.get('redirect_uri')}?error=x`)
    await expect(p).rejects.toThrow()
  })

  it('login rejects on state mismatch and on ?error=', async () => {
    const a = mkOpen()
    const p1 = runNativeLogin(base, mkAuth(), a.open, 5000)
    p1.catch(() => {})
    const u1 = await a.urlP
    const r1 = await fetch(`${u1.searchParams.get('redirect_uri')}?code=c&state=WRONG`)
    expect(r1.status).toBeGreaterThanOrEqual(400)
    await expect(p1).rejects.toThrow(/state/)

    const b = mkOpen()
    const p2 = runNativeLogin(base, mkAuth(), b.open, 5000)
    p2.catch(() => {})
    const u2 = await b.urlP
    await fetch(`${u2.searchParams.get('redirect_uri')}?error=access_denied&error_description=nope`)
    await expect(p2).rejects.toThrow(/access_denied/)
  })

  it('login ignores other paths with 404 and rejects on timeout, closing the server', async () => {
    const a = mkOpen()
    const p = runNativeLogin(base, mkAuth(), a.open, 150)
    p.catch(() => {})
    const u = await a.urlP
    const redirect = u.searchParams.get('redirect_uri')!
    const r = await fetch(redirect.replace('/callback', '/other'))
    expect(r.status).toBe(404)
    await expect(p).rejects.toThrow(/timeout/i)
    await expect(fetch(redirect)).rejects.toThrow()
  })

  it('login exchanges code with verifier', async () => {
    const { open, urlP } = mkOpen()
    const auth = mkAuth()
    const fetchFn = vi.fn(async () => new Response(JSON.stringify(payload), { status: 200 }))
    const p = runNativeLogin(base, auth, open, 5000, fetchFn as never)
    const url = await urlP
    const q = url.searchParams
    const res = await fetch(`${q.get('redirect_uri')}?code=CODE1&state=${q.get('state')}`)
    expect(await res.text()).toBe(`<p>${tMain('errors.login.success')}</p>`)
    await p
    expect(fetchFn).toHaveBeenCalledTimes(1)
    const [calledUrl, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit]
    expect(calledUrl).toBe(`${base}/auth/native/token`)
    expect(init.method).toBe('POST')
    const body = JSON.parse(init.body as string)
    expect(body.code).toBe('CODE1')
    expect(body.code_verifier).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(auth.acceptTokenResponse).toHaveBeenCalledWith(payload)
  })

  it('rejects when token exchange fails', async () => {
    const { open, urlP } = mkOpen()
    const fetchFn = vi.fn(async () => new Response('{}', { status: 400 }))
    const p = runNativeLogin(base, mkAuth(), open, 5000, fetchFn as never)
    p.catch(() => {})
    const q = (await urlP).searchParams
    await fetch(`${q.get('redirect_uri')}?code=C&state=${q.get('state')}`)
    await expect(p).rejects.toThrow(/400/)
  })

  it('token exchange that never answers times out with ServerUnreachableError', async () => {
    const { open, urlP } = mkOpen()
    const fetchFn = vi.fn((_u: string, _i?: RequestInit) => new Promise<Response>(() => {}))
    const p = runNativeLogin(base, mkAuth(), open, 5000, fetchFn as never, 20)
    p.catch(() => {})
    const q = (await urlP).searchParams
    await fetch(`${q.get('redirect_uri')}?code=C&state=${q.get('state')}`)
    await expect(p).rejects.toBeInstanceOf(ServerUnreachableError)
    expect(fetchFn.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal)
  })
})
