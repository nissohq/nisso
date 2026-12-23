// @vitest-environment node
// Not jsdom: like the iPhone app, which has no document or localStorage either.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createBridgeClient } from './client'
import { createDeviceAuth } from './device-auth'
import { ATTACH_TIMEOUT_MS } from '../remote'

class FakeWS {
  static instances: FakeWS[] = []
  readyState = 0
  sent: string[] = []
  onopen: (() => void) | null = null
  onmessage: ((e: { data: string }) => void) | null = null
  onclose: ((e: { code: number }) => void) | null = null
  onerror: (() => void) | null = null
  constructor(public url: string) {
    FakeWS.instances.push(this)
  }
  send(d: string) {
    this.sent.push(d)
  }
  close() {
    this.readyState = 3
  }
  open() {
    this.readyState = 1
    this.onopen?.()
  }
  /** Open, and the Mac accepts the hello. */
  ready() {
    this.open()
    this.push({ type: 'ready' })
  }
  push(o: unknown) {
    this.onmessage?.({ data: JSON.stringify(o) })
  }
  drop(code = 1006) {
    this.readyState = 3
    this.onclose?.({ code })
  }
}

const json = (status: number, body: unknown) =>
  Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(body) } as Response)

const ownCalls = () => ({ openExternal: vi.fn(async () => {}), copyText: vi.fn(async () => {}) })

function setup(fetchImpl = vi.fn(() => json(200, { ok: true, value: 1 })), more: { desk?: boolean } = {}) {
  const store = new Map<string, string>()
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k)
  } as unknown as Storage
  const onUnauthorized = vi.fn()
  const own = ownCalls()
  const client = createBridgeClient({
    base: 'https://mac.ts.net:8443',
    storage,
    fetch: fetchImpl as unknown as typeof fetch,
    WebSocket: FakeWS as unknown as typeof WebSocket,
    client: own,
    onUnauthorized,
    ...more
  })
  return { client, store, fetchImpl, onUnauthorized, own }
}

beforeEach(() => {
  FakeWS.instances = []
  vi.useFakeTimers()
})
afterEach(() => vi.useRealTimers())

describe('bridge client', () => {
  it('opening a link and copying are this device\'s own: they never reach the Mac', async () => {
    const { client, fetchImpl, own } = setup()
    await client.api.openExternal('https://example.com')
    await client.api.copyText('text')
    expect(own.openExternal).toHaveBeenCalledExactlyOnceWith('https://example.com')
    expect(own.copyText).toHaveBeenCalledExactlyOnceWith('text')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('remote method posts encoded args to /api/rpc/<name> with bearer', async () => {
    const { client, store, fetchImpl } = setup()
    store.set('nisso.mobile.token', 'tok')
    const api = client.api as any
    await expect(api.approve('k1', new Uint8Array([1, 2]))).resolves.toBe(1)
    const [url, init] = (fetchImpl.mock.calls[0] as unknown) as [string, RequestInit]
    expect(url).toBe('https://mac.ts.net:8443/api/rpc/approve')
    expect(init.method).toBe('POST')
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok')
    expect(JSON.parse(init.body as string)).toEqual({ args: ['k1', { $bytes: 'AQI=' }] })
  })

  it('push subscription receives forwarded channel args', async () => {
    const { client, store } = setup()
    store.set('nisso.mobile.token', 'tok')
    const c = createBridgeClientWithWs(client)
    const cb = vi.fn()
    const off = (client.api as any).onInbox(cb)
    c.ws().open()
    c.ws().push({ channel: 'inboxChanged', args: [[{ key: 'a' }]] })
    expect(cb).toHaveBeenCalledWith([{ key: 'a' }])
    off()
    c.ws().push({ channel: 'inboxChanged', args: [[]] })
    expect(cb).toHaveBeenCalledTimes(1)
  })

  it('projects go over the bridge, and their change is heard', async () => {
    const { client, store, fetchImpl } = setup()
    store.set('nisso.mobile.token', 'tok')
    await client.api.projectItems(null)
    const [url, init] = (fetchImpl.mock.calls[0] as unknown) as [string, RequestInit]
    expect(url).toBe('https://mac.ts.net:8443/api/rpc/projectItems')
    expect(JSON.parse(init.body as string)).toEqual({ args: [null] })
    const ws = createBridgeClientWithWs(client).ws
    const cb = vi.fn()
    client.api.onProjects(cb)
    ws().open()
    ws().push({ channel: 'projectsChanged', args: [] })
    expect(cb).toHaveBeenCalledTimes(1)
  })

  it('denied method rejects Only on the Mac without a request', async () => {
    const { client, fetchImpl } = setup()
    await expect((client.api as any).vaultAdd()).rejects.toThrow('⟦mobile.macOnly⟧{}')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('local-only pushes are no-op subscriptions', () => {
    const { client } = setup()
    const off = (client.api as any).onOpenItem(() => {})
    expect(typeof off).toBe('function')
    off()
  })

  it('401 clears token and calls onUnauthorized', async () => {
    const { client, store, onUnauthorized } = setup(vi.fn(() => json(401, { error: 'x' })))
    store.set('nisso.mobile.token', 'tok')
    await expect((client.api as any).inbox()).rejects.toThrow()
    expect(store.has('nisso.mobile.token')).toBe(false)
    expect(onUnauthorized).toHaveBeenCalledTimes(1)
    expect(client.paired()).toBe(false)
  })

  it('{ok:false,error} rejects with that message', async () => {
    const { client, store } = setup(vi.fn(() => json(200, { ok: false, error: 'baj van' })))
    store.set('nisso.mobile.token', 'tok')
    await expect((client.api as any).inbox()).rejects.toThrow('baj van')
  })

  it('pair stores the token and connects with hello', async () => {
    const { client, store, fetchImpl } = setup(vi.fn(() => json(200, { deviceId: 'd', token: 'newtok' })))
    await client.pair('ABCD2345', 'iPhone')
    const [url, init] = (fetchImpl.mock.calls[0] as unknown) as [string, RequestInit]
    expect(url).toBe('https://mac.ts.net:8443/api/pair')
    expect(JSON.parse(init.body as string)).toEqual({ code: 'ABCD2345', name: 'iPhone' })
    expect(store.get('nisso.mobile.token')).toBe('newtok')
    expect(client.paired()).toBe(true)
    expect(FakeWS.instances[0].url).toBe('wss://mac.ts.net:8443/api/events')
    FakeWS.instances[0].open()
    expect(JSON.parse(FakeWS.instances[0].sent[0])).toEqual({ type: 'hello', token: 'newtok', visible: true })
  })

  it('pair failure throws the server error', async () => {
    const { client } = setup(vi.fn(() => json(400, { error: '⟦mobile.pairInvalid⟧{}' })))
    await expect(client.pair('X', 'n')).rejects.toThrow('⟦mobile.pairInvalid⟧{}')
    expect(client.paired()).toBe(false)
  })

  it('a message with files waits as long as the Mac may take for them, one without does not', async () => {
    const { client, store } = setup(vi.fn(() => new Promise<never>(() => undefined)) as never)
    store.set('nisso.mobile.token', 'tok')
    const ended: string[] = []
    const send = (name: 'chatSubmit' | 'inboxSay', files?: string[]) => void client.api[name]('s', 'Hi', files).catch(() => ended.push(`${name} ${files?.length ?? 0}`))
    send('chatSubmit')
    send('chatSubmit', [])
    send('chatSubmit', ['/a'])
    send('inboxSay')
    send('inboxSay', ['/a', '/b'])
    await vi.advanceTimersByTimeAsync(20_000)
    expect(ended).toEqual(['chatSubmit 0', 'chatSubmit 0'])
    await vi.advanceTimersByTimeAsync(ATTACH_TIMEOUT_MS)
    expect(ended).toEqual(['chatSubmit 0', 'chatSubmit 0', 'inboxSay 0'])
    await vi.advanceTimersByTimeAsync(ATTACH_TIMEOUT_MS - 20_000)
    expect(ended).toEqual(['chatSubmit 0', 'chatSubmit 0', 'inboxSay 0', 'chatSubmit 1'])
    await vi.advanceTimersByTimeAsync(ATTACH_TIMEOUT_MS)
    expect(ended.at(-1)).toBe('inboxSay 2')
  })

  it('ws reconnects with backoff and resends hello', () => {
    const { client, store } = setup()
    store.set('nisso.mobile.token', 'tok')
    const links: string[] = []
    client.onLink((s) => links.push(s))
    ;(client.api as any).onInbox(() => {})
    expect(FakeWS.instances).toHaveLength(1)
    FakeWS.instances[0].ready()
    FakeWS.instances[0].drop()
    expect(links).toEqual(['down', 'up', 'down'])
    for (const [i, ms] of [500, 1000, 2000, 5000, 10000, 10000].entries()) {
      vi.advanceTimersByTime(ms - 1)
      expect(FakeWS.instances).toHaveLength(i + 1)
      vi.advanceTimersByTime(1)
      expect(FakeWS.instances).toHaveLength(i + 2)
      FakeWS.instances[i + 1].drop()
    }
    vi.advanceTimersByTime(10000)
    FakeWS.instances.at(-1)!.open()
    expect(JSON.parse(FakeWS.instances.at(-1)!.sent[0]).type).toBe('hello')
    // backoff resets after a successful open
    FakeWS.instances.at(-1)!.drop()
    const n = FakeWS.instances.length
    vi.advanceTimersByTime(500)
    expect(FakeWS.instances).toHaveLength(n + 1)
  })

  it('close 4401 clears token, calls onUnauthorized, no reconnect', () => {
    const { client, store, onUnauthorized } = setup()
    store.set('nisso.mobile.token', 'tok')
    ;(client.api as any).onInbox(() => {})
    FakeWS.instances[0].open()
    FakeWS.instances[0].drop(4401)
    expect(onUnauthorized).toHaveBeenCalledTimes(1)
    expect(store.has('nisso.mobile.token')).toBe(false)
    vi.advanceTimersByTime(60000)
    expect(FakeWS.instances).toHaveLength(1)
  })

  it('setVisible(true) after hidden drops an open socket and reconnects with a fresh hello', () => {
    const { client, store } = setup()
    store.set('nisso.mobile.token', 'tok')
    ;(client.api as any).onInbox(() => {})
    const old = FakeWS.instances[0]
    old.open()
    client.setVisible(false)
    client.setVisible(true)
    expect(old.readyState).toBe(3)
    expect(FakeWS.instances).toHaveLength(2)
    FakeWS.instances[1].open()
    expect(JSON.parse(FakeWS.instances[1].sent[0])).toEqual({ type: 'hello', token: 'tok', visible: true })
  })

  it('the Mac app\'s own view keeps its socket when its window shows again', () => {
    const { client, store } = setup(undefined, { desk: true })
    store.set('nisso.mobile.token', 'tok')
    ;(client.api as any).onInbox(() => {})
    const ws = FakeWS.instances[0]
    ws.open()
    client.setVisible(false)
    client.setVisible(true)
    expect(FakeWS.instances).toEqual([ws])
    expect(JSON.parse(ws.sent.at(-1)!)).toEqual({ type: 'visibility', visible: true })
    ws.drop()
    client.setVisible(true)
    expect(FakeWS.instances).toHaveLength(2)
  })

  it('403 without a body error shows the Tailscale message; with one shows it', async () => {
    const a = setup(vi.fn(() => json(403, {})))
    a.store.set('nisso.mobile.token', 'tok')
    await expect((a.client.api as any).inbox()).rejects.toThrow('⟦mobile.forbidden⟧{}')
    const c = setup(vi.fn(() => json(403, { error: '⟦mobile.forbidden⟧{}' })))
    c.store.set('nisso.mobile.token', 'tok')
    await expect((c.client.api as any).inbox()).rejects.toThrow('⟦mobile.forbidden⟧{}')
    const b = setup(vi.fn(() => json(403, { error: '⟦mobile.macOnly⟧{}' })))
    b.store.set('nisso.mobile.token', 'tok')
    await expect((b.client.api as any).inbox()).rejects.toThrow('⟦mobile.macOnly⟧{}')
  })

  it('500 with an error body shows that error; only a network failure shows The Mac is not reachable', async () => {
    const a = setup(vi.fn(() => json(500, { error: 'inner error' })))
    a.store.set('nisso.mobile.token', 'tok')
    await expect((a.client.api as any).inbox()).rejects.toThrow('inner error')
    const b = setup(vi.fn(() => Promise.reject(new TypeError('Failed to fetch'))))
    b.store.set('nisso.mobile.token', 'tok')
    await expect((b.client.api as any).inbox()).rejects.toThrow('⟦mobile.macOffline⟧{}')
  })

  it('a 413 without its text says that it is too large, not a number', async () => {
    const { client, store } = setup(vi.fn(() => Promise.resolve(new Response('', { status: 413 }))))
    store.set('nisso.mobile.token', 'tok')
    await expect((client.api as any).chatUpload(new Uint8Array(1), 'a', 'default')).rejects.toThrow('⟦mobile.tooLarge⟧{}')
    await expect(client.pushTest()).rejects.toThrow('⟦mobile.tooLarge⟧{}')
  })

  it('setVisible(false) sends a visibility message; setVisible(true) reconnects at once when closed', () => {
    const { client, store } = setup()
    store.set('nisso.mobile.token', 'tok')
    ;(client.api as any).onInbox(() => {})
    const ws = FakeWS.instances[0]
    ws.open()
    client.setVisible(false)
    expect(JSON.parse(ws.sent.at(-1)!)).toEqual({ type: 'visibility', visible: false })
    ws.drop()
    client.setVisible(true)
    expect(FakeWS.instances).toHaveLength(2)
  })
})

describe('bridge client liveness', () => {
  it('onLink reports the current state at once on subscribe', () => {
    const { client, store } = setup()
    store.set('nisso.mobile.token', 'tok')
    const a: string[] = []
    client.onLink((s) => a.push(s))
    expect(a).toEqual(['down'])
    ;(client.api as any).onInbox(() => {})
    FakeWS.instances[0].ready()
    const b: string[] = []
    client.onLink((s) => b.push(s))
    expect(b).toEqual(['up'])
  })

  it('no message for 45 s: link goes down and a new socket says hello; any message resets the watchdog', () => {
    const { client, store } = setup()
    store.set('nisso.mobile.token', 'tok')
    const links: string[] = []
    client.onLink((s) => links.push(s))
    ;(client.api as any).onInbox(() => {})
    const first = FakeWS.instances[0]
    first.ready()
    vi.advanceTimersByTime(30_000)
    first.push({ type: 'ping' })
    vi.advanceTimersByTime(30_000)
    expect(FakeWS.instances).toHaveLength(1)
    expect(links).toEqual(['down', 'up'])
    vi.advanceTimersByTime(15_000)
    expect(first.readyState).toBe(3)
    expect(links).toEqual(['down', 'up', 'down'])
    expect(FakeWS.instances).toHaveLength(2)
    FakeWS.instances[1].ready()
    expect(JSON.parse(FakeWS.instances[1].sent[0]).type).toBe('hello')
    expect(links.at(-1)).toBe('up')
  })

  it('a session renewed at 80 % of its life is said on the same socket, once', async () => {
    let token = 's1'
    const client = createBridgeClient({
      base: 'https://vps.example', storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} } as unknown as Storage,
      fetch: vi.fn() as unknown as typeof fetch, WebSocket: FakeWS as unknown as typeof WebSocket, onUnauthorized: vi.fn(), client: ownCalls(),
      auth: { load: async () => {}, paired: () => true, deviceId: () => 'd', pair: async () => {}, token: async () => token, invalidate: () => {}, forget: async () => {} }
    })
    ;(client.api as any).onInbox(() => {})
    await vi.advanceTimersByTimeAsync(0)
    const sock = FakeWS.instances[0]
    sock.ready()
    sock.push({ type: 'ping' })
    await vi.advanceTimersByTimeAsync(0)
    expect(sock.sent).toHaveLength(1)
    token = 's2'
    for (let i = 0; i < 2; i++) {
      sock.push({ type: 'ping' })
      await vi.advanceTimersByTimeAsync(0)
    }
    expect(sock.sent.map((x) => JSON.parse(x).token)).toEqual(['s1', 's2'])
    expect(FakeWS.instances).toHaveLength(1)
  })

  it('an hour of 15-minute sessions with the real device keys stays on one socket', async () => {
    let n = 0
    const answers: Record<string, () => unknown> = { '/api/auth/challenge': () => ({ nonce: 'n' }), '/api/auth/session': () => ({ token: `s${++n}` }) }
    const f = vi.fn(async (url: string) => ({ ok: true, status: 200, json: async () => answers[new URL(url).pathname]() }) as Response) as unknown as typeof fetch
    const auth = createDeviceAuth({
      base: 'https://203.0.113.7', fetch: f, signerFor: async () => ({ alg: 'ed25519' as const, publicKey: async () => '', sign: async () => 'sig' }),
      store: { get: async () => ({ deviceId: 'd', alg: 'ed25519', kind: 'phone' }), put: async () => {}, clear: async () => {} }
    })
    await auth.load()
    const client = createBridgeClient({
      base: 'https://203.0.113.7', storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} } as unknown as Storage,
      fetch: f, WebSocket: FakeWS as unknown as typeof WebSocket, onUnauthorized: vi.fn(), client: ownCalls(), auth
    })
    ;(client.api as any).onInbox(() => {})
    await vi.advanceTimersByTimeAsync(0)
    const sock = FakeWS.instances[0]
    sock.ready()
    let hellos = sock.sent.length
    let last = Date.now()
    for (let t = 0; t < 60 * 60_000; t += 25_000) {
      await vi.advanceTimersByTimeAsync(25_000)
      sock.push({ type: 'ping' })
      await vi.advanceTimersByTimeAsync(0)
      if (sock.sent.length > hellos) {
        hellos = sock.sent.length
        last = Date.now()
      }
      // The server ends a socket whose session ran out: a new hello always came before that.
      expect(Date.now() - last).toBeLessThan(15 * 60_000)
    }
    expect(sock.sent.map((x) => JSON.parse(x)).map((m) => [m.type, m.token])).toEqual([1, 2, 3, 4, 5].map((i) => ['hello', `s${i}`]))
    expect(FakeWS.instances).toHaveLength(1)
  })

  it("link is 'up' only once the Mac answers the hello, not on open", () => {
    const { client, store } = setup()
    store.set('nisso.mobile.token', 'tok')
    const links: string[] = []
    client.onLink((s) => links.push(s))
    ;(client.api as any).onInbox(() => {})
    FakeWS.instances[0].open()
    expect(links).toEqual(['down'])
    FakeWS.instances[0].push({ type: 'ready' })
    expect(links).toEqual(['down', 'up'])
  })

  it('chatClose then chatOpen of one session reach the Mac in that order', async () => {
    const order: string[] = []
    const resolvers: (() => void)[] = []
    const fetchImpl = vi.fn((url: string) => {
      const name = url.split('/').pop()!
      order.push(`start:${name}`)
      return new Promise<Response>((resolve) =>
        resolvers.push(() => {
          order.push(`end:${name}`)
          resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, value: null }) } as Response)
        })
      )
    })
    const { client, store } = setup(fetchImpl as any)
    store.set('nisso.mobile.token', 'tok')
    const api = client.api as any
    const close = api.chatClose('s1')
    const open = api.chatOpen('s1', 'default')
    const other = api.chatOpen('s2', 'default')
    await vi.advanceTimersByTimeAsync(0)
    // s2 is independent; s1's open waits for its close.
    expect(order).toEqual(['start:chatClose', 'start:chatOpen'])
    expect(fetchImpl.mock.calls.map((c) => JSON.parse((c as any)[1].body).args[0])).toEqual(['s1', 's2'])
    resolvers[0]()
    await close
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchImpl.mock.calls.map((c) => JSON.parse((c as any)[1].body).args[0])).toEqual(['s1', 's2', 's1'])
    resolvers[2]()
    resolvers[1]()
    await Promise.all([open, other])
  })

  it('a connect that never opens is retried after the watchdog', () => {
    const { client, store } = setup()
    store.set('nisso.mobile.token', 'tok')
    ;(client.api as any).onInbox(() => {})
    vi.advanceTimersByTime(45_000)
    expect(FakeWS.instances[0].readyState).toBe(3)
    expect(FakeWS.instances).toHaveLength(2)
  })

  it('rpc times out after 20 s with a neutral "no answer in time" (not "Mac offline": a slow VPS answers too) and aborts the request', async () => {
    const fetchImpl = vi.fn((_u: string, _i: RequestInit) => new Promise<Response>(() => {}))
    const { client, store } = setup(fetchImpl as any)
    store.set('nisso.mobile.token', 'tok')
    const p = (client.api as any).inbox()
    const settled = vi.fn()
    p.catch(settled)
    await vi.advanceTimersByTimeAsync(19_999)
    expect(settled).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await expect(p).rejects.toThrow('⟦mobile.noAnswer⟧{}')
    expect((fetchImpl.mock.calls[0][1].signal as AbortSignal).aborted).toBe(true)
  })

  it('a hung body read also times out', async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve({ ok: true, status: 200, json: () => new Promise(() => {}) } as unknown as Response)
    )
    const { client, store } = setup(fetchImpl as any)
    store.set('nisso.mobile.token', 'tok')
    const p = (client.api as any).inbox()
    p.catch(() => {})
    await vi.advanceTimersByTimeAsync(20_000)
    await expect(p).rejects.toThrow('⟦mobile.noAnswer⟧{}')
  })

  it.each(['inboxTalk', 'inboxSay', 'inboxAnswerAsk'])('%s may take long: 120 s', async (method) => {
    const { client, store } = setup(vi.fn(() => new Promise<Response>(() => {})) as any)
    store.set('nisso.mobile.token', 'tok')
    const settled = vi.fn()
    ;(client.api as any)[method]('k', 'x').catch(settled)
    await vi.advanceTimersByTimeAsync(119_000)
    expect(settled).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(settled).toHaveBeenCalled()
  })

  it.each([[5, 130_000], [300, 720_000]])('%i seconds of dictated sound may take %i ms, and then it is the time that was too short, not the Mac that is away', async (seconds, ms) => {
    const fetchImpl = vi.fn((_url: string, _init: RequestInit) => new Promise<Response>(() => {}))
    const { client, store } = setup(fetchImpl as any)
    store.set('nisso.mobile.token', 'tok')
    const p = (client.api as any).dictationTranscribe(new Uint8Array(seconds * 32_000))
    const settled = vi.fn()
    p.catch(settled)
    await vi.advanceTimersByTimeAsync(ms - 1)
    expect(settled).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await expect(p).rejects.toThrow('⟦dictation.tooSlow⟧{}')
    expect(fetchImpl.mock.calls[0][1].signal!.aborted).toBe(true)
  })

  it('a dictation that finds no Mac still says so', async () => {
    const { client, store } = setup(vi.fn(() => Promise.reject(new TypeError('Failed to fetch'))) as any)
    store.set('nisso.mobile.token', 'tok')
    await expect((client.api as any).dictationTranscribe(new Uint8Array(2))).rejects.toThrow('⟦mobile.macOffline⟧{}')
  })

  it('the switch of dictation is asked of the machine, which refuses it where it has a screen of its own', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ error: '⟦mobile.macOnly⟧{}' }), { status: 403 }))
    const { client, store } = setup(fetchImpl as any)
    store.set('nisso.mobile.token', 'tok')
    await expect((client.api as any).dictationSetOn(true)).rejects.toThrow('⟦mobile.macOnly⟧{}')
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('/api/rpc/dictationSetOn'), expect.anything())
  })

  it('chatUpload gets 120 s; pair gets 20 s', async () => {
    const fetchImpl = vi.fn(() => new Promise<Response>(() => {}))
    const { client, store } = setup(fetchImpl as any)
    store.set('nisso.mobile.token', 'tok')
    const up = (client.api as any).chatUpload(new Uint8Array([1]), 'a.png', 'default')
    const settled = vi.fn()
    up.catch(settled)
    await vi.advanceTimersByTimeAsync(119_000)
    expect(settled).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1_000)
    await expect(up).rejects.toThrow('⟦mobile.noAnswer⟧{}')
    const pr = client.pair('ABCD2345', 'iPhone')
    pr.catch(() => {})
    await vi.advanceTimersByTimeAsync(20_000)
    await expect(pr).rejects.toThrow('⟦mobile.macOffline⟧{}')
  })

  describe('push routes', () => {
    const paired = (fetchImpl: ReturnType<typeof vi.fn>) => {
      const env = setup(fetchImpl as never)
      env.store.set('nisso.mobile.token', 'tok')
      return env
    }

    it('pushKey GETs /api/push/key with bearer and returns publicKey', async () => {
      const f = vi.fn(() => json(200, { publicKey: 'BKEY' }))
      const { client } = paired(f)
      await expect(client.pushKey()).resolves.toBe('BKEY')
      const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit]
      expect(url).toBe('https://mac.ts.net:8443/api/push/key')
      expect(init.method).toBe('GET')
      expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok')
    })

    it('pushSubscribe PUTs the subscription JSON', async () => {
      const f = vi.fn(() => json(200, { ok: true }))
      const { client } = paired(f)
      const sub = { endpoint: 'https://web.push.apple.com/x', keys: { p256dh: 'a', auth: 'b' } }
      await client.pushSubscribe(sub)
      const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit]
      expect(url).toBe('https://mac.ts.net:8443/api/push/subscription')
      expect(init.method).toBe('PUT')
      expect(JSON.parse(init.body as string)).toEqual(sub)
    })

    it('pushUnsubscribe DELETEs', async () => {
      const f = vi.fn(() => json(200, { ok: true }))
      const { client } = paired(f)
      await client.pushUnsubscribe()
      const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit]
      expect(url).toBe('https://mac.ts.net:8443/api/push/subscription')
      expect(init.method).toBe('DELETE')
    })

    it('pushWhen GETs the choice, setPushWhen PUTs it', async () => {
      const state = { when: 'never', choices: ['away', 'always', 'never'] }
      const f = vi.fn(() => json(200, state))
      const { client } = paired(f)
      await expect(client.pushWhen()).resolves.toEqual(state)
      await expect(client.setPushWhen('never')).resolves.toEqual(state)
      const calls = f.mock.calls as unknown as [string, RequestInit][]
      expect(calls.map(([url, i]) => [url, i.method, i.body])).toEqual([
        ['https://mac.ts.net:8443/api/push/when', 'GET', undefined],
        ['https://mac.ts.net:8443/api/push/when', 'PUT', '{"when":"never"}']
      ])
    })

    it('pushWhen is null from a machine that does not know it, and leaves out choices this page does not know', async () => {
      await expect(paired(vi.fn(() => json(404, { error: 'Not found' }))).client.pushWhen()).resolves.toBeNull()
      await expect(paired(vi.fn(() => json(200, { ok: true }))).client.pushWhen()).resolves.toBeNull()
      const newer = paired(vi.fn(() => json(200, { when: 'always', choices: ['always', 'weekdays', 'never'] }))).client
      await expect(newer.pushWhen()).resolves.toEqual({ when: 'always', choices: ['always', 'never'] })
      await expect(paired(vi.fn(() => json(500, { error: 'x' }))).client.pushWhen()).rejects.toThrow('x')
      await expect(paired(vi.fn(() => json(404, { error: 'Not found' }))).client.setPushWhen('never')).rejects.toThrow('Not found')
    })

    it('a 401 on a push call clears the token and calls onUnauthorized', async () => {
      const { client, store, onUnauthorized } = paired(vi.fn(() => json(401, { error: 'x' })))
      await expect(client.pushTest()).rejects.toThrow()
      expect(store.has('nisso.mobile.token')).toBe(false)
      expect(onUnauthorized).toHaveBeenCalledTimes(1)
    })

    it('{ok:false,error} from pushTest rejects with that message', async () => {
      const { client } = paired(vi.fn(() => json(200, { ok: false, error: 'No subscription.' })))
      await expect(client.pushTest()).rejects.toThrow('No subscription.')
    })
  })
})

function createBridgeClientWithWs(_c: unknown) {
  return { ws: () => FakeWS.instances[FakeWS.instances.length - 1] }
}
