import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createBridgeClient, hasToken } from '../../shared/bridge/client'
import { AuthRefusedError, type DeviceAuth } from '../../shared/bridge/device-auth'
import { APP_PORTS, LEGACY_PORTS } from '../../shared/coexist'
import { FUNNEL_PORTS } from '../../shared/mobile'
import { deviceName } from './PairScreen'
import { authFor, usesDeviceKeys } from './sign-in'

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
beforeEach(() => {
  FakeWS.all = []
  vi.useFakeTimers({ shouldAdvanceTime: true })
})
afterEach(() => vi.useRealTimers())

describe('how this page signs in', () => {
  const storage = (token: string | null): Storage =>
    ({ getItem: () => token, setItem: (_k: string, v: string) => void (token = v), removeItem: () => void (token = null) }) as unknown as Storage
  const store = () => ({ get: async () => null, put: async () => undefined, clear: async () => undefined })

  it('a phone paired with a VPS by its token goes on with it; a new one there gets a key; the Mac\'s tailnet address stays with tokens', () => {
    expect(authFor('https://vps.tail1234.ts.net', storage('old'), store)).toBeNull()
    expect(authFor('https://vps.tail1234.ts.net', storage(null), store)).not.toBeNull()
    expect(authFor(`https://mac.tail1234.ts.net:${APP_PORTS.tailscaleHttps}`, storage(null), store)).toBeNull()
  })

  it('a leftover token that is refused makes room for a key, without a reload', async () => {
    const base = 'https://mac.tail1234.ts.net:10000'
    const kept = storage('old')
    const auth = fakeAuth()
    auth.on = false
    const onUnauthorized = vi.fn()
    const client = createBridgeClient({
      base,
      storage: kept,
      fetch: vi.fn(() => res(401, {})) as unknown as typeof fetch,
      WebSocket: FakeWS as unknown as typeof WebSocket,
      auth: authFor(base, kept, store),
      client: { openExternal: async () => {}, copyText: async () => {} },
      authAfter: () => (authFor(base, kept, store) ? auth : null),
      onUnauthorized
    })
    expect(client.paired()).toBe(true)
    expect(client.unpair).toBeUndefined()
    await expect(client.api.inbox()).rejects.toThrow()
    expect(onUnauthorized).toHaveBeenCalledOnce()
    expect(client.paired()).toBe(false)
    await client.pair('ABCDEFGH', 'iPhone')
    expect(auth.pair).toHaveBeenCalledWith('ABCDEFGH', 'iPhone', 'phone')
    expect(client.unpair).toBeDefined()
  })
})

describe('where keys are used', () => {
  it('a public https address uses keys; the Mac on the tailnet and the dev bridge keep tokens', () => {
    for (const u of ['https://203.0.113.7:47843', 'https://nisso.example.com', 'https://vps.example.com']) expect(usesDeviceKeys(u), u).toBe(true)
    for (const u of ['http://127.0.0.1:9781', 'https://localhost', 'https://mac.tail1234.ts.net:19535', 'nope']) expect(usesDeviceKeys(u), u).toBe(false)
  })

  it('under its Tailscale name the port tells the public address of a Mac from its tailnet one', () => {
    for (const port of FUNNEL_PORTS) expect(usesDeviceKeys(`https://mac.tail1234.ts.net${port === 443 ? '' : `:${port}`}`), String(port)).toBe(true)
    for (const port of [APP_PORTS.tailscaleHttps, LEGACY_PORTS.tailscaleHttps]) {
      expect(FUNNEL_PORTS).not.toContain(port)
      expect(usesDeviceKeys(`https://mac.tail1234.ts.net:${port}`), String(port)).toBe(false)
    }
  })

  it('a phone that a VPS knows by its token, on the tailnet at 443, is not sent to pairing again', () => {
    expect(usesDeviceKeys('https://vps.tail1234.ts.net', true)).toBe(false)
    expect(usesDeviceKeys('https://vps.tail1234.ts.net', false)).toBe(true)
    // A public listener never takes a token.
    expect(usesDeviceKeys('https://vps.example.com', true)).toBe(true)
  })

  it('tells whether there is a token, also where nothing can be stored', () => {
    const storage = (get: () => string | null) => ({ getItem: get }) as unknown as Storage
    expect(hasToken(storage(() => 'abc'))).toBe(true)
    expect(hasToken(storage(() => null))).toBe(false)
    expect(hasToken(storage(() => { throw new Error('denied') }))).toBe(false)
    expect(hasToken(null)).toBe(false)
  })

  it('names the device for the list', () => {
    expect(deviceName('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)')).toBe('iPhone')
    expect(deviceName('Mozilla/5.0 (Linux; Android 15)')).toBe('Android')
  })
})
