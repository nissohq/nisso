import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { encodeError } from '../../shared/i18n/errors'
import { createBridgeClient } from './bridge-client'
import { AuthRefusedError, readPairLink, usesDeviceKeys, type DeviceAuth } from './device-auth'
import { deviceName } from './PairScreen'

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

describe('where keys are used, and the pair link', () => {
  it('a public https address uses keys; the tailnet and the dev bridge keep tokens', () => {
    expect(usesDeviceKeys('https://203.0.113.7:47843')).toBe(true)
    expect(usesDeviceKeys('https://nisso.example.com')).toBe(true)
    for (const u of ['https://mac.tail1.ts.net', 'http://127.0.0.1:47802', 'https://localhost', 'nope']) expect(usesDeviceKeys(u), u).toBe(false)
  })

  it('reads the code from the fragment only', () => {
    expect(readPairLink({ pathname: '/pair', hash: '#code=abcd-efgh' })).toEqual({ code: 'ABCD-EFGH', kind: 'phone', name: '' })
    expect(readPairLink({ pathname: '/pair', hash: '#code=ABCD-EFGH&kind=view&name=Anna%20Mac%20(view)' })).toEqual({ code: 'ABCD-EFGH', kind: 'view', name: 'Anna Mac (view)' })
    expect(readPairLink({ pathname: '/pair', hash: '#code=nope' })).toBeNull()
    expect(readPairLink({ pathname: '/', hash: '#code=ABCD-EFGH' })).toBeNull()
  })

  it('names the device for the list', () => {
    expect(deviceName('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)')).toBe('iPhone')
    expect(deviceName('Mozilla/5.0 (Linux; Android 15)')).toBe('Android')
  })
})
