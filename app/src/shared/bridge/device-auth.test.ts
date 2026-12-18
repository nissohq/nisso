// @vitest-environment node
// Not jsdom: like the iPhone app, which has no document or localStorage either.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { encodeError } from '../i18n/errors'
import { createBridgeClient } from './client'
import { AuthRefusedError, createDeviceAuth, readPairLink, type DeviceAuth, type DeviceSigner, type KeyStore, type StoredDevice } from './device-auth'

class FakeWS {
  static all: FakeWS[] = []
  readyState = 0
  sent: string[] = []
  onopen: (() => void) | null = null
  onmessage: ((e: { data: string }) => void) | null = null
  onclose: ((e: { code: number }) => void) | null = null
  onerror: (() => void) | null = null
  constructor(public url: string) {
    FakeWS.all.push(this)
  }
  send(d: string) {
    this.sent.push(d)
  }
  close() {
    this.readyState = 3
  }
}
const res = (status: number, body: unknown) => Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(body) } as Response)

function fakeAuth(): DeviceAuth & { n: number; refused: boolean; on: boolean } {
  return {
    n: 0,
    refused: false,
    on: true,
    load: async () => undefined,
    paired() { return this.on },
    deviceId() { return this.on ? 'dev1' : null },
    pair: vi.fn(async () => undefined),
    async token() {
      if (this.refused) throw new AuthRefusedError()
      return `t${this.n}`
    },
    invalidate() { this.n++ },
    async forget() { this.on = false }
  }
}
function setup(fetchImpl: (url: string, init: RequestInit) => Promise<Response>) {
  const auth = fakeAuth()
  const onUnauthorized = vi.fn()
  const setItem = vi.fn()
  const f = vi.fn(fetchImpl)
  const client = createBridgeClient({
    base: 'https://203.0.113.7',
    storage: { getItem: () => null, setItem, removeItem: () => undefined } as unknown as Storage,
    fetch: f as unknown as typeof fetch,
    WebSocket: FakeWS as unknown as typeof WebSocket,
    client: { openExternal: async () => {}, copyText: async () => {} },
    auth,
    onUnauthorized
  })
  return { auth, client, f, onUnauthorized, setItem }
}
const bearerOf = (init: RequestInit) => (init.headers as Record<string, string>).Authorization

beforeEach(() => {
  FakeWS.all = []
  vi.useFakeTimers({ shouldAdvanceTime: true })
})
afterEach(() => vi.useRealTimers())

describe('the mobile client with a device key (spec https pairing §8.4)', () => {
  it('sends the session token and refreshes it once on a 401', async () => {
    const s = setup((_u, init) => (bearerOf(init) === 'Bearer t0' ? res(401, {}) : res(200, { ok: true, value: 7 })))
    expect(await s.client.api.inbox()).toBe(7)
    expect(s.f.mock.calls.map(([, i]) => bearerOf(i))).toEqual(['Bearer t0', 'Bearer t1'])
    expect(s.onUnauthorized).not.toHaveBeenCalled()
  })

  it('a second 401 is reported but does not unpair; a refused key does', async () => {
    const s = setup(() => res(401, {}))
    await expect(s.client.api.inbox()).rejects.toThrow()
    expect(s.f).toHaveBeenCalledTimes(2)
    expect(s.onUnauthorized).not.toHaveBeenCalled()
    s.auth.refused = true
    await expect(s.client.api.inbox()).rejects.toThrow()
    expect(s.onUnauthorized).toHaveBeenCalledTimes(1)
    expect(s.client.paired()).toBe(false)
  })

  it('the socket says hello with a session; a closed session gets a new one, a revoked device unpairs', async () => {
    const s = setup(() => res(200, { ok: true, value: 1 }))
    s.client.setVisible(true)
    await vi.waitFor(() => expect(FakeWS.all).toHaveLength(1))
    FakeWS.all[0].readyState = 1
    FakeWS.all[0].onopen!()
    expect(JSON.parse(FakeWS.all[0].sent[0])).toMatchObject({ type: 'hello', token: 't0' })
    // The VPS restarted: the session is unknown, the key is still good.
    FakeWS.all[0].onclose!({ code: 4401 })
    await vi.waitFor(() => expect(FakeWS.all).toHaveLength(2), { timeout: 3000 })
    FakeWS.all[1].onopen!()
    expect(JSON.parse(FakeWS.all[1].sent[0])).toMatchObject({ token: 't1' })
    expect(s.onUnauthorized).not.toHaveBeenCalled()
    s.auth.refused = true
    FakeWS.all[1].onclose!({ code: 4401 })
    await vi.waitFor(() => expect(s.onUnauthorized).toHaveBeenCalled(), { timeout: 3000 })
    expect(FakeWS.all).toHaveLength(2)
  })

  it('pairs with a key, never with a stored token; "unpair this phone" revokes itself', async () => {
    const s = setup(() => res(200, { ok: true }))
    await s.client.pair('ABCDEFGH', 'iPhone')
    expect(s.auth.pair).toHaveBeenCalledWith('ABCDEFGH', 'iPhone', 'phone')
    expect(s.setItem).not.toHaveBeenCalled()
    await s.client.unpair!()
    expect(s.f).toHaveBeenLastCalledWith('https://203.0.113.7/api/auth/devices/revoke', expect.objectContaining({ body: '{"id":"dev1"}' }))
    expect(s.onUnauthorized).toHaveBeenCalled()
  })

  it('an unreachable VPS is "offline", not unpaired', async () => {
    const s = setup(() => Promise.reject(new TypeError('network')))
    await expect(s.client.api.inbox()).rejects.toThrow(encodeError('mobile.macOffline'))
    expect(s.onUnauthorized).not.toHaveBeenCalled()
  })
})

describe('a device with a signer of its own, as the iPhone app has it', () => {
  const BASE = 'https://203.0.113.7:47843'
  const signer = (over: Partial<DeviceSigner> = {}): DeviceSigner => ({ alg: 'p256', publicKey: async () => 'PUBLIC', sign: async (text) => `signed(${text})`, ...over })
  function device(kept: StoredDevice | null, sig = signer(), answer: Record<string, () => [number, unknown]> = {}) {
    const posts: [string, Record<string, unknown>][] = []
    const f = vi.fn(async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname
      posts.push([path, JSON.parse(init.body as string)])
      const [status, body] = answer[path]?.() ?? { '/api/auth/pair': [200, { deviceId: 'd2' }], '/api/auth/challenge': [200, { nonce: 'n' }], '/api/auth/session': [200, { token: 'session' }] }[path]!
      return res(status as number, body)
    })
    const store: KeyStore = { get: vi.fn(async () => kept), put: vi.fn(async () => undefined), clear: vi.fn(async () => undefined) }
    const signerFor = vi.fn(async () => sig)
    const auth = createDeviceAuth({ base: `${BASE}/`, store, signerFor, fetch: f as unknown as typeof fetch })
    return { auth, f, posts, store, signerFor }
  }
  const KEPT: StoredDevice = { deviceId: 'd1', alg: 'p256', kind: 'phone' }

  it('pairs with its public key, keeps no key in the store, and signs for a session', async () => {
    const s = device(null)
    await s.auth.load()
    expect(s.auth.paired()).toBe(false)
    await s.auth.pair('ABCD-EFGH', 'iPhone', 'phone')
    expect(s.signerFor).toHaveBeenCalledExactlyOnceWith(null)
    expect(s.store.put).toHaveBeenCalledWith({ deviceId: 'd2', alg: 'p256', kind: 'phone' }, expect.anything())
    expect(s.auth.deviceId()).toBe('d2')
    expect(await s.auth.token()).toBe('session')
    expect(s.posts).toEqual([
      ['/api/auth/pair', { code: 'ABCD-EFGH', name: 'iPhone', kind: 'phone', alg: 'p256', publicKey: 'PUBLIC' }],
      ['/api/auth/challenge', { deviceId: 'd2' }],
      ['/api/auth/session', { deviceId: 'd2', nonce: 'n', sig: `signed(nisso-auth-v1\n${BASE}\nd2\nn)`, origin: BASE }]
    ])
  })

  it('a stored device signs with its own signer', async () => {
    const s = device(KEPT)
    await s.auth.load()
    expect(s.auth.paired()).toBe(true)
    await Promise.all([s.auth.token(), s.auth.token()])
    expect(s.signerFor).toHaveBeenCalledExactlyOnceWith(KEPT)
    expect(s.posts).toHaveLength(2)
  })

  it('a signer that cannot sign now (a locked phone) is no refusal: the pairing stays', async () => {
    const s = device(KEPT, signer({ sign: async () => Promise.reject(new Error('locked')) }))
    await s.auth.load()
    const onUnauthorized = vi.fn()
    const client = createBridgeClient({
      base: BASE, auth: s.auth, fetch: s.f as unknown as typeof fetch, WebSocket: FakeWS as unknown as typeof WebSocket, onUnauthorized,
      client: { openExternal: async () => {}, copyText: async () => {} }
    })
    await expect(client.api.inbox()).rejects.toThrow(encodeError('mobile.macOffline'))
    expect(onUnauthorized).not.toHaveBeenCalled()
    expect(client.paired()).toBe(true)
  })

  it('a machine that does not answer in 20 s is offline', async () => {
    const s = device(KEPT)
    s.f.mockImplementation((_u, init) => new Promise((_ok, no) => init.signal!.addEventListener('abort', () => no(new Error('aborted')))))
    await s.auth.load()
    const late = expect(s.auth.token()).rejects.toThrow(encodeError('mobile.macOffline'))
    await vi.advanceTimersByTimeAsync(20_000)
    await late
  })

  it('a session that comes after the device was forgotten does not revive it', async () => {
    const s = device(KEPT)
    await s.auth.load()
    const late = expect(s.auth.token()).rejects.toThrow(AuthRefusedError)
    await s.auth.forget()
    await late
    expect(s.auth.paired()).toBe(false)
  })
})

describe('the pair link', () => {
  it('reads the code from the fragment only', () => {
    expect(readPairLink({ pathname: '/pair', hash: '#code=abcd-efgh' })).toEqual({ code: 'ABCD-EFGH', kind: 'phone', name: '' })
    expect(readPairLink({ pathname: '/pair', hash: '#code=ABCD-EFGH&kind=view&name=Anna%20Mac%20(view)' })).toEqual({ code: 'ABCD-EFGH', kind: 'view', name: 'Anna Mac (view)' })
    expect(readPairLink({ pathname: '/pair', hash: '#code=nope' })).toBeNull()
    expect(readPairLink({ pathname: '/', hash: '#code=ABCD-EFGH' })).toBeNull()
  })

})
