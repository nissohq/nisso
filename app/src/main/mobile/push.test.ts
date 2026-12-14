import { describe, expect, it, vi } from 'vitest'
import { IDENTITY } from '../../shared/identity'
import type { StateFile } from '../state-file'
import type { InboxItem } from '../../shared/inbox'
import { parseHash } from '../../renderer/mobile/routes'
import type { PlannedNotification } from '../notify-policy'
import type { PushSubscriptionData } from '../../shared/mobile'
import {
  createAwayDetector, createPusher, loadOrCreateVapid, payloadFor, validateSubscription,
  type PowerMonitorLike, type PusherDeps, type SendPush
} from './push'

function fakeFile(initial: unknown = null) {
  let data: unknown = initial
  const write = vi.fn((v: unknown) => { data = JSON.parse(JSON.stringify(v)) })
  const read = vi.fn(<T>(fallback: T): T => (data === null ? fallback : (JSON.parse(JSON.stringify(data)) as T)))
  return { file: { read, write } as unknown as StateFile, read, write }
}

// routes.ts (renderer) is only imported for parseHash; the node tsconfig has no DOM lib, so declare the global it names.
declare global {
  // eslint-disable-next-line no-var, @typescript-eslint/no-explicit-any
  var window: any
}

const b64 = (n: number, fill = 7): string => Buffer.alloc(n, fill).toString('base64url')
const GOOD = { publicKey: b64(65), privateKey: b64(32) }

describe('loadOrCreateVapid', () => {
  it('generates keys once, writes them 0600 and reuses them', () => {
    const { file, write } = fakeFile()
    const generate = vi.fn(() => GOOD)
    const a = loadOrCreateVapid(file, generate)
    expect(a).toEqual(GOOD)
    expect(write).toHaveBeenCalledWith(GOOD, 0o600)
    const b = loadOrCreateVapid(file, generate)
    expect(b).toEqual(a)
    expect(generate).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['a partial file', { publicKey: GOOD.publicKey }],
    ['short strings', { publicKey: 'pub', privateKey: 'priv' }],
    ['a public key of the wrong length', { publicKey: b64(64), privateKey: GOOD.privateKey }],
    ['a private key of the wrong length', { publicKey: GOOD.publicKey, privateKey: b64(33) }],
    ['keys that are not base64url', { publicKey: `${GOOD.publicKey.slice(0, -2)}+/`, privateKey: GOOD.privateKey }]
  ])('%s is regenerated', (_n, stored) => {
    const { file, write } = fakeFile(stored)
    const generate = vi.fn(() => GOOD)
    expect(loadOrCreateVapid(file, generate)).toEqual(GOOD)
    expect(generate).toHaveBeenCalledTimes(1)
    expect(write).toHaveBeenCalledWith(GOOD, 0o600)
  })

  it('a write failure does not throw: it logs and returns null (push stays off)', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { file, write } = fakeFile()
    write.mockImplementation(() => { throw new Error('EACCES') })
    expect(loadOrCreateVapid(file, () => GOOD)).toBeNull()
    expect(spy).toHaveBeenCalled()
    vi.restoreAllMocks()
  })

  it('real generated keys pass their own validation', () => {
    const { file } = fakeFile()
    const a = loadOrCreateVapid(file)!
    expect(loadOrCreateVapid(file, () => { throw new Error('must not regenerate') })).toEqual(a)
  })
})

const keys = { p256dh: 'BNcabc_-', auth: 'tBHabc_-' }
const sub = (endpoint: string, k: unknown = keys): unknown => ({ endpoint, keys: k })

describe('validateSubscription', () => {
  it('accepts an Apple subscription', () => {
    const v = validateSubscription({ endpoint: 'https://web.push.apple.com/QGxabc', keys, expirationTime: null })
    expect(v).toEqual({ endpoint: 'https://web.push.apple.com/QGxabc', keys })
    expect(v).not.toHaveProperty('expirationTime')
  })

  it('rejects bad subscriptions', () => {
    const bad: unknown[] = [
      sub('http://web.push.apple.com/x'),
      sub('https://evil.example/x'),
      sub('https://web.push.apple.com.evil.example/x'),
      sub(`https://web.push.apple.com/${'a'.repeat(1025 - 'https://web.push.apple.com/'.length)}`),
      sub('https://web.push.apple.com/x', { p256dh: 'a'.repeat(201), auth: 'abc' }),
      sub('https://web.push.apple.com/x', { p256dh: 'abc', auth: '' }),
      sub('https://web.push.apple.com/x', { p256dh: 'abc', auth: 'a+b/' }),
      { endpoint: 'https://web.push.apple.com/x' },
      null,
      'str'
    ]
    for (const b of bad) expect(validateSubscription(b)).toBeNull()
  })

  it('accepts the dev hosts', () => {
    expect(validateSubscription(sub('https://fcm.googleapis.com/fcm/send/abc'))).not.toBeNull()
    expect(validateSubscription(sub('https://updates.push.services.mozilla.com/wpush/v2/abc'))).not.toBeNull()
  })
})

describe('payloadFor', () => {
  it('payload for an inbox item', () => {
    const plan = { title: 'Waiting for approval', body: 'coder · Fix', key: 'kanban:main:t1' }
    expect(payloadFor(plan, [], 3)).toEqual({
      title: 'Waiting for approval', body: 'coder · Fix', url: '/#/inbox/kanban%3Amain%3At1', badge: 3, tag: 'kanban:main:t1'
    })
  })

  it('payload for a chat approval opens the chat', () => {
    const items = [{ key: 'chat:s1:r1', kind: 'chat-approval', who: 'default', sessionId: 's1', title: 't', at: 1 }] as InboxItem[]
    const p = payloadFor({ title: 'a', body: 'b', key: 'chat:s1:r1' }, items, 1)
    expect(p.url).toBe('/#/chat/default/s1')
    expect(parseHash(p.url.slice(1))).toEqual({ tab: 'chat', profile: 'default', session: 's1' })
  })

  it('payload for a summary', () => {
    const p = payloadFor({ title: 'Needs you', body: '5 new items waiting for you', key: null }, [], 5)
    expect(p.url).toBe('/#/inbox')
    expect(p.tag).toBe('summary')
  })

  it('long text is cut', () => {
    const p = payloadFor({ title: 't'.repeat(100), body: 'b'.repeat(300), key: null }, [], 0)
    expect(p.body).toHaveLength(200)
    expect(p.body.endsWith('…')).toBe(true)
    expect(p.title).toHaveLength(80)
    expect(p.title.endsWith('…')).toBe(true)
  })
})

function fakePm(state: string) {
  const handlers = new Map<string, () => void>()
  const pm = {
    state,
    getSystemIdleState: vi.fn((_t: number) => pm.state),
    on: vi.fn((e: string, fn: () => void) => { handlers.set(e, fn) }),
    off: vi.fn((e: string, fn: () => void) => { if (handlers.get(e) === fn) handlers.delete(e) })
  }
  return { pm: pm as typeof pm & PowerMonitorLike, handlers }
}

describe('createAwayDetector', () => {
  it("idle state 'idle' or 'locked' is away; 'active' and 'unknown' are not", () => {
    for (const [state, away] of [['idle', true], ['locked', true], ['active', false], ['unknown', false]] as const) {
      const { pm } = fakePm(state)
      expect(createAwayDetector(pm).isAway()).toBe(away)
    }
  })

  it('lock-screen makes it away until unlock-screen', () => {
    const { pm, handlers } = fakePm('active')
    const d = createAwayDetector(pm)
    expect(d.isAway()).toBe(false)
    handlers.get('lock-screen')!()
    expect(d.isAway()).toBe(true)
    handlers.get('unlock-screen')!()
    expect(d.isAway()).toBe(false)
  })

  it('it asks for the 300 s threshold', () => {
    const { pm } = fakePm('active')
    createAwayDetector(pm).isAway()
    expect(pm.getSystemIdleState).toHaveBeenCalledWith(300)
  })

  it('dispose removes both listeners', () => {
    const { pm, handlers } = fakePm('active')
    createAwayDetector(pm).dispose()
    expect(handlers.size).toBe(0)
    expect(pm.off).toHaveBeenCalledTimes(2)
  })
})

describe('createPusher', () => {
  const subA: PushSubscriptionData = { endpoint: 'https://web.push.apple.com/AAA-secret', keys: { p256dh: 'p', auth: 'a' } }
  const subB: PushSubscriptionData = { endpoint: 'https://web.push.apple.com/BBB-secret', keys: { p256dh: 'p', auth: 'a' } }
  const plans: PlannedNotification[] = [
    { title: 'Waiting for approval', body: 'x', key: 'kanban:main:t1' },
    { title: 'Error', body: 'y', key: 'kanban:main:t2' }
  ]
  const items = [
    { key: 'kanban:main:t1', kind: 'approval', title: 'a', who: 'coder', at: 1 },
    { key: 'kanban:main:t2', kind: 'failed', title: 'b', who: 'coder', taskId: 't2', at: 1 }
  ] as InboxItem[]

  function make(over: Partial<PusherDeps> = {}, send: SendPush = vi.fn(async () => ({}))) {
    const setPush = vi.fn(() => true)
    const deps: PusherDeps = {
      devices: { pushTargets: () => [{ id: 'a', push: subA }, { id: 'b', push: subB }], setPush },
      vapid: { publicKey: 'PUB', privateKey: 'PRIV' },
      send,
      items: () => items,
      isEnabled: () => true,
      isAway: () => true,
      visibleDeviceIds: () => new Set(),
      ...over
    }
    return { pusher: createPusher(deps), send: send as ReturnType<typeof vi.fn>, setPush }
  }
  const failing = (statusCode?: number): SendPush => vi.fn(async () => { throw Object.assign(new Error('x'), { statusCode }) })

  it('sends every plan to every subscribed device when away', async () => {
    const { pusher, send } = make()
    pusher.notify(plans)
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(4))
    const [sub, payload, opts] = send.mock.calls[0]
    expect(sub).toEqual(subA)
    const p = JSON.parse(payload as string)
    expect(p).toEqual(payloadFor(plans[0], items, 2))
    expect(opts).toEqual({
      TTL: 86400, urgency: 'high', timeout: 10000,
      vapidDetails: { subject: IDENTITY.vapidSubject, publicKey: 'PUB', privateKey: 'PRIV' }
    })
  })

  it('nothing is sent when the Mac is not away', async () => {
    const { pusher, send } = make({ isAway: () => false })
    pusher.notify(plans)
    await Promise.resolve()
    expect(send).not.toHaveBeenCalled()
  })

  it("a guest's approval is sent also when the Mac is not away", async () => {
    const guest = { key: 'chat:g1:r1', kind: 'chat-approval', title: 'a', who: 'share-0123456789abcdef', sessionId: 'g1', guest: { name: 'Anna', bot: 'Kira' }, at: 1 } as InboxItem
    const own = { ...guest, key: 'chat:s1:r2', guest: undefined } as InboxItem
    const join = { ...guest, key: 'join:1', kind: 'guest-join' } as InboxItem
    const plan = (key: string | null): PlannedNotification => ({ title: 't', body: 'b', key })
    const { pusher, send } = make({ isAway: () => false, items: () => [...items, own, guest, join], visibleDeviceIds: () => new Set(['b']) })
    pusher.notify([...plans, plan(own.key), plan(guest.key), plan(join.key), plan(null), plan('chat:gone:1')])
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1))
    expect(send.mock.calls[0][0]).toEqual(subA)
    expect(JSON.parse(send.mock.calls[0][1] as string).url).toBe('/#/chat/share-0123456789abcdef/g1')
    const off = make({ isAway: () => false, isEnabled: () => false, items: () => [guest] })
    off.pusher.notify([plan(guest.key)])
    expect(off.send).not.toHaveBeenCalled()
  })

  it('nothing is sent when phone access is off', async () => {
    const { pusher, send } = make({ isEnabled: () => false })
    pusher.notify(plans)
    await Promise.resolve()
    expect(send).not.toHaveBeenCalled()
  })

  it('a visible device is skipped, the others still get it', async () => {
    const { pusher, send } = make({ visibleDeviceIds: () => new Set(['a']) })
    pusher.notify(plans)
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2))
    expect(send.mock.calls.every((c) => (c[0] as PushSubscriptionData).endpoint === subB.endpoint)).toBe(true)
  })

  it("404 and 410 delete that device's subscription", async () => {
    for (const code of [404, 410]) {
      const { pusher, setPush } = make({}, failing(code))
      pusher.notify([plans[0]])
      await vi.waitFor(() => expect(setPush).toHaveBeenCalledTimes(2))
      expect(setPush).toHaveBeenCalledWith('a', null)
      expect(setPush).toHaveBeenCalledWith('b', null)
    }
  })

  it('a 410 for an old endpoint does not delete a subscription made while the send was in flight', async () => {
    let current = subA
    let reject: (e: unknown) => void = () => {}
    const send: SendPush = vi.fn(() => new Promise((_res, rej) => { reject = rej }))
    const setPush = vi.fn(() => true)
    const { pusher } = make({ devices: { pushTargets: () => [{ id: 'a', push: current }], setPush } }, send)
    pusher.notify([plans[0]])
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1))
    current = subB // the phone turned push off and on again meanwhile
    reject(Object.assign(new Error('gone'), { statusCode: 410 }))
    await new Promise((r) => setTimeout(r, 0))
    expect(setPush).not.toHaveBeenCalled()
  })

  it('403, 429, 500 and a network error keep the subscription and do not throw', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    for (const code of [403, 429, 500, undefined]) {
      const send = failing(code)
      const { pusher, setPush } = make({}, send)
      expect(() => pusher.notify([plans[0]])).not.toThrow()
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2))
      await new Promise((r) => setTimeout(r, 0))
      expect(setPush).not.toHaveBeenCalled()
    }
    vi.restoreAllMocks()
  })

  it('errors are logged without the endpoint', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const send = failing(500)
    const { pusher } = make({}, send)
    pusher.notify([plans[0]])
    await vi.waitFor(() => expect(spy).toHaveBeenCalled())
    const logged = JSON.stringify(spy.mock.calls)
    expect(logged).not.toContain('secret')
    expect(logged).not.toContain('web.push.apple.com')
    vi.restoreAllMocks()
  })

  it('test sends "Test notification" to that device even when not away and visible', async () => {
    const { pusher, send } = make({ isAway: () => false, visibleDeviceIds: () => new Set(['a']) })
    await pusher.test('a')
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0][0]).toEqual(subA)
    expect(JSON.parse(send.mock.calls[0][1] as string)).toEqual({
      title: 'Test notification', body: 'Nisso notifications are working.', url: '/#/inbox', badge: 2, tag: 'test'
    })
  })

  it('test on a device without a subscription rejects', async () => {
    const { pusher, send } = make()
    await expect(pusher.test('zzz')).rejects.toThrow('⟦mobile.noSubscription⟧{}')
    expect(send).not.toHaveBeenCalled()
  })

  it('test rejects when the send fails, and drops a dead subscription', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { pusher, setPush } = make({}, failing(410))
    await expect(pusher.test('a')).rejects.toThrow('⟦mobile.testPushFailed⟧{}')
    expect(setPush).toHaveBeenCalledWith('a', null)
    vi.restoreAllMocks()
  })
})
