import { createDecipheriv } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExpoPushData } from '../../shared/mobile'
import { createExpoSender, nodeTimer, sealPush, validateExpoPush } from './expo-push'
import type { PushPayload } from './push'

const key = Buffer.alloc(32, 5).toString('base64url')
const target: ExpoPushData = { kind: 'expo', token: 'ExponentPushToken[abcdefghij-SECRET]', key }
const payload: PushPayload = { title: 'Approve the invoice', body: 'Kira', url: '/#/inbox/kanban%3Aa%3A1', badge: 2, tag: 'kanban:a:1' }
const general = { title: 'Nisso', body: 'Something needs you' }
const MIN = 60_000

/** As the phone's extension does: nonce 12, text, tag 16, no additional data. */
function open(k: string, enc: string): PushPayload {
  const b = Buffer.from(enc, 'base64')
  const d = createDecipheriv('aes-256-gcm', Buffer.from(k, 'base64url'), b.subarray(0, 12))
  d.setAuthTag(b.subarray(b.length - 16))
  return JSON.parse(Buffer.concat([d.update(b.subarray(12, b.length - 16)), d.final()]).toString('utf8')) as PushPayload
}

const json = (v: unknown, status = 200): Response => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } })
const goneError = { status: 'error', message: `"${target.token}" is not a registered push notification recipient`, details: { error: 'DeviceNotRegistered' } }

function setup(answer: (path: string, body: never, signal: AbortSignal) => Response | Promise<Response>) {
  const clock = { t: 1_000_000 }
  const timers = new Set<{ fn: () => void; at: number }>()
  const calls: { url: string; init: RequestInit; body: never }[] = []
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string) as never
    calls.push({ url, init, body })
    return answer(url.split('/').at(-1)!, body, init.signal!)
  })
  const sender = createExpoSender({
    fetch,
    now: () => clock.t,
    setTimer: (fn, ms) => {
      const t = { fn, at: clock.t + ms }
      timers.add(t)
      return () => void timers.delete(t)
    }
  })
  const settle = () => new Promise((r) => setTimeout(r, 0))
  const pass = async (ms: number) => {
    clock.t += ms
    for (const t of [...timers]) if (t.at <= clock.t && timers.delete(t)) t.fn()
    await settle()
  }
  return { sender, calls, timers, pass, settle }
}
const owner = (current = true) => ({ is: current, current() { return this.is }, gone: vi.fn() })

let log: ReturnType<typeof vi.spyOn>
beforeEach(() => { log = vi.spyOn(console, 'error').mockImplementation(() => {}) })
afterEach(() => {
  expect(JSON.stringify(log.mock.calls)).not.toMatch(/SECRET|PushToken|invoice|inbox/)
  expect(JSON.stringify(log.mock.calls)).not.toContain(key)
  vi.restoreAllMocks()
})

describe('validateExpoPush', () => {
  it('takes the two spellings of a token and a key of 32 bytes, and nothing beside them', () => {
    expect(validateExpoPush({ ...target, more: 1 })).toEqual(target)
    expect(validateExpoPush({ ...target, token: 'ExpoPushToken[abcdefghij]' })).not.toBeNull()
  })
  it('refuses anything else', () => {
    for (const token of ['https://evil', 'ExponentPushToken[short]', `ExponentPushToken[${'a'.repeat(101)}]`, 'ExponentPushToken[abcdefghij]x', 'ExponentPushToken[abcdefghij]\n', 7]) expect(validateExpoPush({ ...target, token })).toBeNull()
    for (const k of ['short', Buffer.alloc(31).toString('base64url'), Buffer.alloc(33).toString('base64url'), `${key}=`, `${key}\n`, undefined]) expect(validateExpoPush({ ...target, key: k })).toBeNull()
    expect(validateExpoPush(null)).toBeNull()
  })
})

describe('sealPush', () => {
  it('opens with the key only, and is another text each time', () => {
    const enc = sealPush(key, payload)
    expect(open(key, enc)).toEqual(payload)
    expect(sealPush(key, payload)).not.toBe(enc)
    expect(() => open(Buffer.alloc(32, 6).toString('base64url'), enc)).toThrow()
  })

  it('half a character in a title does not make it unreadable for the phone', () => {
    expect(open(key, sealPush(key, { ...payload, title: 'ab\ud83d' })).title).toBe('ab\ufffd')
  })
})

describe('createExpoSender', () => {
  it('sends the general sentence, the sound and the number readable, the rest encrypted', async () => {
    const { sender, calls } = setup(() => json({ data: { status: 'ok', id: 'r1' } }))
    expect(await sender.send(target, payload, general)).toBe('ok')
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe('https://exp.host/--/api/v2/push/send')
    expect(calls[0].init).toMatchObject({ method: 'POST', redirect: 'error' })
    const sent = calls[0].body as { data: { enc: string } }
    expect(sent).toEqual({ to: target.token, ...general, sound: 'default', badge: 2, mutableContent: true, priority: 'high', data: { v: 1, enc: expect.any(String) } })
    expect(JSON.stringify(sent)).not.toMatch(/Approve the invoice|Kira|kanban/)
    expect(open(key, sent.data.enc)).toEqual(payload)
  })

  it.each([
    ['letters of three bytes', { title: '\u6f22'.repeat(5000), body: '\u6f22'.repeat(5000) }],
    ['emoji', { title: '\u{1f468}\u200d\u{1f4bb}'.repeat(500), body: '\u{1f468}\u200d\u{1f4bb}'.repeat(500) }],
    ['what JSON writes with six', { title: '\u0001'.repeat(5000), body: '\u0001'.repeat(5000) }],
    ['a short title with a long text', { body: 'x'.repeat(9000) }],
    ['a long link', { title: 'x'.repeat(9000), url: `/#/inbox/${'a'.repeat(5000)}`, tag: 'a'.repeat(5000) }]
  ])('always fits: %s', async (_n, over) => {
    const { sender, calls } = setup(() => json({ data: { status: 'ok', id: 'r1' } }))
    await sender.send(target, { ...payload, ...over }, general)
    const sent = calls[0].body as { data: { enc: string } }
    expect(sent.data.enc.length).toBeLessThanOrEqual(2500) // the length proven with the real service
    const got = open(key, sent.data.enc)
    expect(got.title.length).toBeGreaterThan(10)
    expect(got.body.length).toBeGreaterThan(3)
    expect(`${got.title}${got.body}`).not.toMatch(/\p{Surrogate}|\ufffd/u)
    if ('url' in over) expect(got).toMatchObject({ url: '/#/inbox', tag: 'summary' })
    else expect(got).toMatchObject({ url: payload.url, tag: payload.tag })
    if (!('title' in over)) expect(got.title).toBe(payload.title)
  })

  it('a ticket with DeviceNotRegistered is gone, and no receipt is asked for', async () => {
    const { sender, timers } = setup(() => json({ data: goneError }))
    expect(await sender.send(target, payload, general, owner())).toBe('gone')
    expect(timers.size).toBe(0)
  })

  it.each([
    ['429', () => json({ errors: [{ code: 'TOO_MANY_REQUESTS', message: target.token }] }, 429)],
    ['500 and no JSON', () => new Response(target.token, { status: 500 })],
    ['200 and no JSON', () => new Response(target.token)],
    ['200 and nothing in it', () => json(null)],
    ['another error of the ticket', () => json({ data: { status: 'error', message: target.token, details: { error: 'MessageTooBig' } } })],
    ['an error it does not know', () => json({ data: { status: 'error', message: 'x', details: { error: target.token } } })],
    ['no network', () => { throw new Error(`connect ${target.token}`) }]
  ])('%s is failed, sent once and logged without a token', async (_n, answer) => {
    const { sender, calls, timers } = setup(answer)
    expect(await sender.send(target, payload, general, owner())).toBe('failed')
    expect(calls).toHaveLength(1)
    expect(timers.size).toBe(0)
    expect(log).toHaveBeenCalledTimes(1)
  })

  it('an answer that is too long is not read to its end', async () => {
    let given = 0
    const cancelled = vi.fn()
    const { sender, timers } = setup(() => new Response(new ReadableStream({
      pull: (c) => {
        if (given > 1_000_000) return c.close()
        given += 4096
        c.enqueue(new Uint8Array(4096).fill(32))
      },
      cancel: cancelled
    })))
    expect(await sender.send(target, payload, general, owner())).toBe('failed')
    expect(given).toBeLessThan(100_000)
    expect(cancelled).toHaveBeenCalledTimes(1)
    expect(timers.size).toBe(0)
    expect(log).toHaveBeenCalledTimes(1)
  })

  it('the receipts of a full question fit, also when all of them are errors', async () => {
    let n = 0
    const { sender, pass } = setup((p) => (p === 'send' ? json({ data: { status: 'ok', id: `0198c1a2-0000-7000-8000-${String(++n).padStart(12, '0')}` } }) : json({ data: Object.fromEntries(ids.map((id) => [id, goneError])) })))
    const ids = Array.from({ length: 1000 }, (_, i) => `0198c1a2-0000-7000-8000-${String(i + 1).padStart(12, '0')}`)
    const o = owner()
    for (let i = 0; i < 1000; i++) await sender.send(target, payload, general, o)
    await pass(15 * MIN)
    expect(o.gone).toHaveBeenCalledTimes(1000)
  })

  const hangs = (_p: string, _b: never, signal: AbortSignal) => new Promise<Response>((_res, rej) => signal.addEventListener('abort', () => rej(signal.reason)))

  it('a service that does not answer is given up after ten seconds', async () => {
    const { sender, pass } = setup(hangs)
    const done = vi.fn()
    void sender.send(target, payload, general).then(done)
    await pass(9_999)
    expect(done).not.toHaveBeenCalled()
    await pass(1)
    expect(done).toHaveBeenCalledWith('failed')
  })

  it('asks for the receipts once, after 15 minutes, those that are due together', async () => {
    let n = 0
    const { sender, calls, pass, timers } = setup((p) => (p === 'send' ? json({ data: { status: 'ok', id: `r${++n}` } }) : json({ data: {} })))
    const o = owner()
    await sender.send(target, payload, general, o)
    await sender.send(target, payload, general, o)
    await pass(MIN)
    await sender.send(target, payload, general, o)
    await pass(14 * MIN - 1)
    expect(calls).toHaveLength(3)
    await pass(1)
    expect(calls).toHaveLength(4)
    expect(calls[3].url).toBe('https://exp.host/--/api/v2/push/getReceipts')
    expect(calls[3].body).toEqual({ ids: ['r1', 'r2'] })
    await pass(MIN)
    expect(calls[4].body).toEqual({ ids: ['r3'] })
    await pass(60 * MIN)
    expect(calls).toHaveLength(5)
    expect(timers.size).toBe(0)
    expect(o.gone).not.toHaveBeenCalled()
  })

  it('a receipt with DeviceNotRegistered says so to its owner only', async () => {
    let n = 0
    const { sender, pass } = setup((p) => (p === 'send' ? json({ data: { status: 'ok', id: `r${++n}` } }) : json({ data: { r1: goneError, r2: { status: 'ok' }, r3: { status: 'error', message: target.token, details: { error: 'MessageRateExceeded' } } } })))
    const [a, b, c] = [owner(), owner(), owner()]
    for (const o of [a, b, c]) await sender.send(target, payload, general, o)
    await pass(15 * MIN)
    expect(a.gone).toHaveBeenCalledTimes(1)
    expect(b.gone).not.toHaveBeenCalled()
    expect(c.gone).not.toHaveBeenCalled()
  })

  it('a failed question for receipts is not asked again', async () => {
    const { sender, calls, pass, timers } = setup((p) => (p === 'send' ? json({ data: { status: 'ok', id: 'r1' } }) : json({}, 503)))
    await sender.send(target, payload, general, owner())
    await pass(15 * MIN)
    await pass(60 * MIN)
    expect(calls).toHaveLength(2)
    expect(timers.size).toBe(0)
  })

  it('what is not current any more is not asked about', async () => {
    const { sender, calls, pass, timers } = setup(() => json({ data: { status: 'ok', id: 'r1' } }))
    const o = owner()
    await sender.send(target, payload, general, o)
    expect(timers.size).toBe(1)
    o.is = false
    sender.prune()
    expect(timers.size).toBe(0)
    await sender.send(target, payload, general, o) // revoked while it was being sent
    expect(timers.size).toBe(0)
    o.is = true
    await sender.send(target, payload, general, o)
    o.is = false // gone without a word (the command line took it out of the file)
    await pass(15 * MIN)
    expect(calls.map((c) => c.url.split('/').at(-1))).toEqual(['send', 'send', 'send'])
  })

  it('stop ends what is under way and what is pending, and nothing is sent after it', async () => {
    let hang = false
    const { sender, calls, timers } = setup((p, b, s) => (hang ? hangs(p, b, s) : json({ data: { status: 'ok', id: 'r1' } })))
    await sender.send(target, payload, general, owner())
    hang = true
    const under = sender.send(target, payload, general, owner())
    sender.stop()
    expect(await under).toBe('failed')
    expect(timers.size).toBe(0)
    expect(await sender.send(target, payload, general, owner())).toBe('failed')
    expect(calls).toHaveLength(2)
  })

  it('its timers do not keep the process alive', () => {
    const unref = vi.fn()
    const spy = vi.spyOn(globalThis, 'setTimeout').mockReturnValue({ unref } as unknown as NodeJS.Timeout)
    nodeTimer(() => {}, 5)
    spy.mockRestore()
    expect(unref).toHaveBeenCalledTimes(1)
  })
})
