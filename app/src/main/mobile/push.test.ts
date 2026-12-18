import { describe, expect, it, vi } from 'vitest'
import { IDENTITY } from '../../shared/identity'
import type { StateFile } from '../state-file'
import type { InboxItem } from '../../shared/inbox'
import { parseHash } from '../../renderer/mobile/routes'
import type { PlannedNotification } from '../notify-policy'
import type { ExpoPushData, PushSubscriptionData, PushTarget, PushWhen } from '../../shared/mobile'
import {
  createAwayDetector, createPusher, loadOrCreateVapid, payloadFor, validatePushTarget, validateSubscription,
  type PowerMonitorLike, type PusherDeps, type SendPush
} from './push'
import { DeviceStore } from './devices'
import { createExpoSender } from './expo-push'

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

describe('validatePushTarget', () => {
  const key = b64(32)
  it('takes either kind', () => {
    const web = { endpoint: 'https://web.push.apple.com/QGxabc', keys }
    expect(validatePushTarget(web)).toEqual(web)
    const expo = { kind: 'expo', token: 'ExponentPushToken[abcdefghij]', key }
    expect(validatePushTarget({ ...expo, endpoint: web.endpoint })).toEqual(expo)
  })
  it('refuses a token or a key that is none, also with a good web subscription beside it', () => {
    expect(validatePushTarget({ kind: 'expo', token: 'https://evil', key })).toBeNull()
    expect(validatePushTarget({ kind: 'expo', token: 'ExponentPushToken[abcdefghij]', key: 'short' })).toBeNull()
    expect(validatePushTarget({ kind: 'expo', endpoint: 'https://web.push.apple.com/QGxabc', keys })).toBeNull()
    expect(validatePushTarget(null)).toBeNull()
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

  it('the link of an item that is gone, of a chat approval without its chat, and of names with any letter', () => {
    const url = (item: Partial<InboxItem> | null, key: string) => payloadFor({ title: 'a', body: 'b', key }, item ? [{ key, title: 't', at: 1, who: 'x', kind: 'ask', ...item }] : [], 1).url
    expect(url(null, 'chat:s1:r1')).toBe('/#/inbox/chat%3As1%3Ar1')
    expect(url({ kind: 'chat-approval' }, 'chat:s1:r1')).toBe('/#/inbox/chat%3As1%3Ar1')
    expect(url({ kind: 'ask', sessionId: 's1' }, 'ask:1')).toBe('/#/inbox/ask%3A1')
    expect(url({ kind: 'chat-approval', who: 'b/ñ', sessionId: 's 1?#' }, 'k')).toBe('/#/chat/b%2F%C3%B1/s%201%3F%23')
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

  it('a character is never cut in half', () => {
    const p = payloadFor({ title: `${'t'.repeat(78)}\u{1f600}tt`, body: '', key: null }, [], 0)
    expect(p.title).toBe(`${'t'.repeat(78)}…`)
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

  function make(over: Partial<PusherDeps> = {}, send: SendPush = vi.fn(async () => ({})), when: Record<string, PushWhen> = {}) {
    const setPush = vi.fn(() => true)
    const expo = { send: vi.fn(async () => 'ok' as const), prune: vi.fn(), stop: vi.fn() }
    const deps: PusherDeps = {
      devices: { pushTargets: () => [{ id: 'a', push: subA }, { id: 'b', push: subB }], setPush, pushWhen: (id) => when[id] ?? 'away', on: () => undefined, off: () => undefined },
      choices: ['away', 'always', 'never'],
      expo,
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

  describe('when each phone is told', () => {
    const atTheMac = { isAway: () => false }
    const to = (send: ReturnType<typeof vi.fn>) => send.mock.calls.map((c) => (c[0] as PushSubscriptionData).endpoint)
    const guest = { key: 'chat:g1:r1', kind: 'chat-approval', title: 'a', who: 'share-0123456789abcdef', sessionId: 'g1', guest: { name: 'Anna', bot: 'Kira' }, at: 1 } as InboxItem
    const approval: PlannedNotification = { title: 't', body: 'b', key: guest.key }

    it("'always' is told while the owner is at the Mac", () => {
      const { pusher, send } = make(atTheMac, undefined, { a: 'always' })
      pusher.notify([plans[0], { title: 'Needs you', body: '5 new items', key: null }])
      expect(to(send)).toEqual([subA.endpoint, subA.endpoint])
    })

    it("'never' is not told, and the test push still comes", async () => {
      const { pusher, send } = make({}, undefined, { a: 'never', b: 'never' })
      pusher.notify(plans)
      expect(send).not.toHaveBeenCalled()
      await pusher.test('a')
      expect(to(send)).toEqual([subA.endpoint])
    })

    it('two phones have their own choice', () => {
      const here = make(atTheMac, undefined, { a: 'never', b: 'always' })
      here.pusher.notify([plans[0]])
      expect(to(here.send)).toEqual([subB.endpoint])
      const away = make({}, undefined, { a: 'away', b: 'never' })
      away.pusher.notify([plans[0]])
      expect(to(away.send)).toEqual([subA.endpoint])
    })

    it("a guest's approval is told with 'away' also at the Mac, as today, but not with 'never'", () => {
      const { pusher, send } = make({ ...atTheMac, items: () => [...items, guest] }, undefined, { a: 'away', b: 'never' })
      pusher.notify([plans[0], approval])
      expect(to(send)).toEqual([subA.endpoint])
      expect(JSON.parse(send.mock.calls[0][1] as string).tag).toBe(guest.key)
    })

    it('a device on screen is not told in any case', () => {
      for (const when of ['away', 'always', 'never'] as const) {
        const { pusher, send } = make({ items: () => [guest], visibleDeviceIds: () => new Set(['a', 'b']) }, undefined, { a: when, b: when })
        pusher.notify([approval])
        expect(send).not.toHaveBeenCalled()
      }
    })

    it('phone access that is off tells nobody', () => {
      const { pusher, send } = make({ isEnabled: () => false }, undefined, { a: 'always' })
      pusher.notify(plans)
      expect(send).not.toHaveBeenCalled()
    })

    it("says what is chosen; without a desk a stored 'away' is 'always'", () => {
      const mac = make({}, undefined, { b: 'never' })
      expect(mac.pusher.when('a')).toEqual({ when: 'away', choices: ['away', 'always', 'never'] })
      expect(mac.pusher.when('b').when).toBe('never')
      const vps = make({ choices: ['always', 'never'] }, undefined, { b: 'never' })
      expect(vps.pusher.when('a')).toEqual({ when: 'always', choices: ['always', 'never'] })
      expect(vps.pusher.when('b').when).toBe('never')
    })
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
    const { pusher } = make({ devices: { pushTargets: () => [{ id: 'a', push: current }], setPush, pushWhen: () => 'away', on: () => undefined, off: () => undefined } }, send)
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

describe('createPusher and the iPhone app', () => {
  const token = (n: string): ExpoPushData => ({ kind: 'expo', token: `ExponentPushToken[SECRET-${n}-0123]`, key: b64(32) })
  const web: PushSubscriptionData = { endpoint: 'https://web.push.apple.com/AAA-secret', keys: { p256dh: 'p', auth: 'a' } }
  const items = [{ key: 'kanban:a:1', kind: 'approval', title: 'Approve the invoice', who: 'Kira', at: 1 }] as InboxItem[]
  const plan: PlannedNotification = { title: 'Approve the invoice', body: 'Kira', key: 'kanban:a:1' }
  const gone = { status: 'error', message: 'SECRET', details: { error: 'DeviceNotRegistered' } }

  function make(reply: (path: string) => unknown, targets: PushTarget[] = [token('a')]) {
    const { file } = fakeFile()
    const devices = new DeviceStore(file)
    const pair = (t: PushTarget | null): string => {
      const id = devices.exchange(devices.startPairing().code, 'iPhone')!.deviceId
      if (t) devices.setPush(id, t)
      return id
    }
    const ids = targets.map(pair)
    const clock = { t: 0 }
    const timers = new Set<{ fn: () => void; at: number }>()
    const sent: { path: string; body: { to: string; title: string; body: string; data: { enc: string } } }[] = []
    const expo = createExpoSender({
      fetch: async (url, init) => {
        const path = url.split('/').at(-1)!
        sent.push({ path, body: JSON.parse(init.body as string) })
        return new Response(JSON.stringify({ data: await reply(path) }))
      },
      now: () => clock.t,
      setTimer: (fn, ms) => {
        const t = { fn, at: clock.t + ms }
        timers.add(t)
        return () => void timers.delete(t)
      }
    })
    const send = vi.fn(async () => ({}))
    const pusher = createPusher({ devices, choices: ['away', 'always', 'never'], expo, vapid: { publicKey: 'PUB', privateKey: 'PRIV' }, send, items: () => items, isEnabled: () => true, isAway: () => true, visibleDeviceIds: () => new Set() })
    const settle = () => new Promise((r) => setTimeout(r, 0))
    const later = async () => {
      clock.t += 15 * 60_000
      for (const t of [...timers]) if (timers.delete(t)) t.fn()
      await settle()
    }
    return { pusher, devices, ids, pair, sent, send, timers, settle, later }
  }
  const ticketThen = (receipt: unknown) => (path: string) => (path === 'send' ? { status: 'ok', id: 'r1' } : { r1: receipt })

  it('nothing of the text leaves readable, and a web device gets what it got before', async () => {
    const t = make(ticketThen({ status: 'ok' }), [token('a'), web])
    t.pusher.notify([plan])
    await t.settle()
    expect(t.sent).toHaveLength(1)
    expect(t.sent[0].body).toMatchObject({ to: token('a').token, title: 'Nisso', body: 'Something needs you', badge: 1 })
    expect(JSON.stringify(t.sent)).not.toMatch(/Approve the invoice|Kira|kanban/)
    expect(t.send).toHaveBeenCalledTimes(1)
    expect(t.send).toHaveBeenCalledWith(web, JSON.stringify(payloadFor(plan, items, 1)), expect.anything())
  })

  it('a ticket with DeviceNotRegistered drops the target', async () => {
    const t = make(() => gone)
    t.pusher.notify([plan])
    await t.settle()
    expect(t.devices.pushTargets()).toEqual([])
    expect(t.devices.list()).toHaveLength(1)
  })

  it('a receipt does too, but not one registered meanwhile', async () => {
    const t = make(ticketThen(gone))
    t.pusher.notify([plan])
    await t.settle()
    await t.later()
    expect(t.devices.pushTargets()).toEqual([])

    // The same token with a new key: the app was installed again. Registered while the question was on its way.
    let answer: (v: unknown) => void = () => {}
    const u = make((path) => (path === 'send' ? { status: 'ok', id: 'r1' } : new Promise((res) => { answer = res })))
    u.pusher.notify([plan])
    await u.settle()
    await u.later()
    expect(u.sent.map((s) => s.path)).toEqual(['send', 'getReceipts'])
    const again = { ...token('a'), key: b64(32, 8) }
    u.devices.setPush(u.ids[0], again)
    answer({ r1: gone })
    await u.settle()
    expect(u.devices.pushTargets()).toEqual([{ id: u.ids[0], push: again }])
  })

  it('revoking the device, turning push off and another registration end the wait for the receipt', async () => {
    const ends: ((t: ReturnType<typeof make>) => unknown)[] = [
      (t) => t.devices.revoke(t.ids[0]),
      (t) => t.devices.setPush(t.ids[0], null),
      (t) => t.devices.setPush(t.ids[0], token('b')),
      (t) => t.devices.setPush(t.pair(null), token('a'))
    ]
    for (const end of ends) {
      const t = make(ticketThen(gone))
      t.pusher.notify([plan])
      await t.settle()
      expect(t.timers.size).toBe(1)
      end(t)
      expect(t.timers.size).toBe(0)
    }
  })

  it('a receipt asked about an earlier registration does not drop the same one registered again', async () => {
    const t = make(ticketThen(gone))
    t.pusher.notify([plan])
    await t.settle()
    t.devices.setPush(t.ids[0], { ...token('a') })
    await t.later()
    expect(t.devices.pushTargets()).toEqual([{ id: t.ids[0], push: token('a') }])

    // Registered while the question was on its way.
    let answer: (v: unknown) => void = () => {}
    const u = make((path) => (path === 'send' ? { status: 'ok', id: 'r1' } : new Promise((res) => { answer = res })))
    u.pusher.notify([plan])
    await u.settle()
    await u.later()
    u.devices.setPush(u.ids[0], { ...token('a') })
    answer({ r1: gone })
    await u.settle()
    expect(u.devices.pushTargets()).toHaveLength(1)
  })

  it('an error of the service keeps it and logs no token; the test push says that it failed', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const t = make(() => { throw new Error(token('a').token) })
    await expect(t.pusher.test(t.ids[0])).rejects.toThrow('⟦mobile.testPushFailed⟧{}')
    expect(t.devices.pushTargets()).toHaveLength(1)
    expect(spy).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(spy.mock.calls)).not.toMatch(/SECRET|PushToken/)
    vi.restoreAllMocks()
  })

  it('a phone whose send hangs does not hold up the others', async () => {
    let n = 0
    const t = make(() => (++n === 1 ? new Promise(() => {}) : { status: 'ok', id: 'r2' }), [token('a'), token('b'), web])
    t.pusher.notify([plan])
    await t.settle()
    expect(t.sent.map((s) => s.body.to)).toEqual([token('a').token, token('b').token])
    expect(t.send).toHaveBeenCalledTimes(1)
  })

  it('dispose lets go of the devices and of the timers', async () => {
    const t = make(ticketThen({ status: 'ok' }))
    t.pusher.notify([plan])
    await t.settle()
    t.pusher.dispose()
    expect(t.timers.size).toBe(0)
    expect(t.devices.listenerCount('changed')).toBe(0)
  })
})
