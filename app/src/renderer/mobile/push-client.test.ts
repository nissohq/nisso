import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { disablePush, enablePush, listenForSwOpen, pushSupport, resyncPush, syncAppBadge, urlBase64ToUint8Array, type PushClient } from './push-client'

const subJson = { endpoint: 'https://web.push.apple.com/x', keys: { p256dh: 'p', auth: 'a' } }

function fakes(opts: { existing?: boolean; permission?: NotificationPermission; existingKey?: number[] | null } = {}) {
  const order: string[] = []
  const sub = { options: { applicationServerKey: opts.existingKey === null ? null : new Uint8Array(opts.existingKey ?? [1, 0, 1]).buffer }, toJSON: () => subJson, unsubscribe: vi.fn(async () => { order.push('unsubscribe'); return true }) }
  const pushManager = {
    getSubscription: vi.fn(async () => (opts.existing ? sub : null)),
    subscribe: vi.fn(async () => sub)
  }
  const reg = Promise.resolve({ pushManager } as unknown as ServiceWorkerRegistration)
  const client = {
    pushKey: vi.fn(async () => { order.push('key'); return 'AQAB' }),
    pushSubscribe: vi.fn(async () => { order.push('subscribe') }),
    pushUnsubscribe: vi.fn(async () => { order.push('delete') }),
    pushTest: vi.fn(async () => {})
  } satisfies PushClient
  const requestPermission = vi.fn(async () => {
    order.push('permission')
    return opts.permission ?? 'granted'
  })
  vi.stubGlobal('Notification', { requestPermission, permission: opts.permission ?? 'granted' })
  return { order, sub, pushManager, reg, client, requestPermission }
}

afterEach(() => vi.unstubAllGlobals())

describe('enablePush', () => {
  it('requestPermission is called before any other async work', () => {
    const f = fakes()
    const p = enablePush(f.client, f.reg)
    // Synchronously, before any microtask ran: nothing else has been touched yet.
    expect(f.requestPermission).toHaveBeenCalledTimes(1)
    expect(f.client.pushKey).not.toHaveBeenCalled()
    return p
  })

  it('enable subscribes with the decoded VAPID key and posts toJSON()', async () => {
    const f = fakes()
    await expect(enablePush(f.client, f.reg)).resolves.toBe('on')
    const arg = (f.pushManager.subscribe.mock.calls[0] as unknown[])[0] as { userVisibleOnly: boolean; applicationServerKey: Uint8Array }
    expect(arg.userVisibleOnly).toBe(true)
    expect(Array.from(arg.applicationServerKey)).toEqual([1, 0, 1])
    expect(f.client.pushSubscribe).toHaveBeenCalledWith(subJson)
  })

  it("denied permission returns 'denied' and posts nothing", async () => {
    const f = fakes({ permission: 'denied' })
    await expect(enablePush(f.client, f.reg)).resolves.toBe('denied')
    expect(f.client.pushKey).not.toHaveBeenCalled()
    expect(f.client.pushSubscribe).not.toHaveBeenCalled()
  })

  it('an existing subscription bound to a different VAPID key is replaced', async () => {
    const f = fakes({ existing: true, existingKey: [9, 9, 9] })
    await enablePush(f.client, f.reg)
    expect(f.sub.unsubscribe).toHaveBeenCalledTimes(1)
    expect(f.pushManager.subscribe).toHaveBeenCalledTimes(1)
    expect(f.order.indexOf('unsubscribe')).toBeLessThan(f.order.indexOf('subscribe'))
    expect(f.client.pushSubscribe).toHaveBeenCalledWith(subJson)
  })

  it('a subscription whose key is not exposed is reused', async () => {
    const f = fakes({ existing: true, existingKey: null })
    await enablePush(f.client, f.reg)
    expect(f.sub.unsubscribe).not.toHaveBeenCalled()
    expect(f.pushManager.subscribe).not.toHaveBeenCalled()
  })

  it('an existing subscription is reused', async () => {
    const f = fakes({ existing: true })
    await enablePush(f.client, f.reg)
    expect(f.pushManager.subscribe).not.toHaveBeenCalled()
    expect(f.client.pushSubscribe).toHaveBeenCalledWith(subJson)
  })
})

describe('disable / resync', () => {
  it('disable deletes on the Mac before unsubscribing locally', async () => {
    const f = fakes({ existing: true })
    await disablePush(f.client, f.reg)
    expect(f.order).toEqual(['delete', 'unsubscribe'])
  })

  it('resync re-posts an existing subscription only when granted', async () => {
    const granted = fakes({ existing: true })
    await resyncPush(granted.client, granted.reg)
    expect(granted.client.pushSubscribe).toHaveBeenCalledWith(subJson)
    const denied = fakes({ existing: true, permission: 'default' })
    await resyncPush(denied.client, denied.reg)
    expect(denied.client.pushSubscribe).not.toHaveBeenCalled()
    const none = fakes({ existing: false })
    await resyncPush(none.client, none.reg)
    expect(none.client.pushSubscribe).not.toHaveBeenCalled()
  })

  it('resync swallows errors', async () => {
    const f = fakes({ existing: true })
    f.client.pushSubscribe.mockRejectedValue(new Error('x'))
    await expect(resyncPush(f.client, f.reg)).resolves.toBeUndefined()
  })
})

describe('listenForSwOpen', () => {
  it('ignores urls that are not /#/…', () => {
    let handler: (e: Event) => void = () => {}
    const sw = { addEventListener: vi.fn((_t: string, h: (e: Event) => void) => (handler = h)), removeEventListener: vi.fn() }
    const setHash = vi.fn()
    const off = listenForSwOpen(sw as unknown as ServiceWorkerContainer, setHash)
    const send = (data: unknown) => handler({ data } as unknown as Event)
    send({ type: 'nisso:open', url: 'https://evil.example/' })
    send({ type: 'nisso:open', url: '/x' })
    send({ type: 'other', url: '/#/inbox' })
    send(null)
    expect(setHash).not.toHaveBeenCalled()
    // A service worker of an older version may still run.
    send({ type: 'hermes:open', url: '/#/inbox/k1' })
    expect(setHash).toHaveBeenLastCalledWith('#/inbox/k1')
    setHash.mockClear()
    send({ type: 'nisso:open', url: '/#/inbox/k1' })
    expect(setHash).toHaveBeenCalledWith('#/inbox/k1')
    off()
    expect(sw.removeEventListener).toHaveBeenCalledWith('message', handler)
  })
})

describe('syncAppBadge', () => {
  it('sets n, clears at 0, and is a no-op without support', () => {
    const nav = { setAppBadge: vi.fn(async () => {}), clearAppBadge: vi.fn(async () => {}) }
    syncAppBadge(3, nav as unknown as Navigator)
    expect(nav.setAppBadge).toHaveBeenCalledWith(3)
    syncAppBadge(0, nav as unknown as Navigator)
    expect(nav.clearAppBadge).toHaveBeenCalledTimes(1)
    expect(() => syncAppBadge(2, {} as Navigator)).not.toThrow()
    const bad = { setAppBadge: vi.fn(() => Promise.reject(new Error('x'))) }
    expect(() => syncAppBadge(1, bad as unknown as Navigator)).not.toThrow()
  })
})

describe('pushSupport / base64', () => {
  const win = (o: { sw?: boolean; pm?: boolean; n?: boolean; standalone?: boolean; mm?: boolean }) => {
    const w: Record<string, unknown> = {
      navigator: { ...(o.sw === false ? {} : { serviceWorker: {} }), standalone: o.standalone },
      matchMedia: () => ({ matches: !!o.mm })
    }
    if (o.pm !== false) w.PushManager = class {}
    if (o.n !== false) w.Notification = class {}
    return w as unknown as Window
  }
  it('covers the three results', () => {
    expect(pushSupport(win({ sw: false }))).toBe('unsupported')
    expect(pushSupport(win({ pm: false }))).toBe('unsupported')
    expect(pushSupport(win({ n: false }))).toBe('unsupported')
    expect(pushSupport(win({}))).toBe('not-standalone')
    expect(pushSupport(win({ standalone: true }))).toBe('ok')
    expect(pushSupport(win({ mm: true }))).toBe('ok')
  })
  it('decodes base64url', () => {
    expect(Array.from(urlBase64ToUint8Array('-_8'))).toEqual([251, 255])
  })
})
