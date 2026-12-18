import { decodeError } from '../../shared/i18n/errors'
import type { AppToPage, PageToApp } from '../../shared/bridge/host'
import { AuthRefusedError } from '../../shared/bridge/device-auth'
import { createHostAuth } from './host-auth'
import type { HostPort } from './host'

function fakeHost() {
  const asked: PageToApp[] = []
  const listeners = new Set<(m: AppToPage) => void>()
  const host: HostPort = { post: (m) => void asked.push(m), on: (cb) => (listeners.add(cb), () => void listeners.delete(cb)) }
  return { host, asked, listeners, say: (m: AppToPage) => [...listeners].forEach((l) => l(m)) }
}
const idOf = (m: PageToApp): number => (m as { id: number }).id
const codeOf = (p: Promise<unknown>) => p.then(() => 'no error', (e) => decodeError(e)?.code ?? e)

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

describe('a session from the app around the page', () => {
  it('token() asks the host once for parallel calls', async () => {
    const h = fakeHost()
    const auth = createHostAuth(h.host)
    const both = Promise.all([auth.token(), auth.token()])
    expect(h.asked).toEqual([{ type: 'token', id: 1 }])
    h.say({ type: 'token', id: 1, token: 't1' })
    expect(await both).toEqual(['t1', 't1'])
    expect(await auth.token()).toBe('t1')
    expect(h.asked).toHaveLength(1)
    expect(h.listeners.size).toBe(0)
  })

  it('asks again after a minute: the app renews it in time, the page does not know when', async () => {
    const h = fakeHost()
    const auth = createHostAuth(h.host)
    const first = auth.token()
    h.say({ type: 'token', id: 1, token: 't1' })
    await first
    vi.advanceTimersByTime(60_000)
    const next = auth.token()
    expect(h.asked[1]).toEqual({ type: 'token', id: 2 })
    h.say({ type: 'token', id: 2, token: 't2' })
    expect(await next).toBe('t2')
  })

  it('invalidate asks again, for another one', async () => {
    const h = fakeHost()
    const auth = createHostAuth(h.host)
    const first = auth.token()
    h.say({ type: 'token', id: 1, token: 't1' })
    await first
    auth.invalidate()
    const next = auth.token()
    expect(h.asked[1]).toEqual({ type: 'token', id: 2, fresh: true })
    h.say({ type: 'token', id: 2, token: 't2' })
    expect(await next).toBe('t2')
    expect(h.asked).toHaveLength(2)
  })

  it('an answer from before invalidate is not kept', async () => {
    const h = fakeHost()
    const auth = createHostAuth(h.host)
    const old = auth.token()
    auth.invalidate()
    const next = auth.token()
    h.say({ type: 'token', id: idOf(h.asked[1]), token: 'new' })
    h.say({ type: 'token', id: idOf(h.asked[0]), token: 'old' })
    expect(await old).toBe('old')
    expect(await next).toBe('new')
    expect(await auth.token()).toBe('new')
  })

  it('a host that does not answer in 10 s is offline, and its late answer is nothing', async () => {
    const h = fakeHost()
    const auth = createHostAuth(h.host)
    const code = codeOf(auth.token())
    vi.advanceTimersByTime(10_000)
    expect(await code).toBe('mobile.macOffline')
    h.say({ type: 'token', id: 1, token: 'late' })
    void auth.token()
    expect(h.asked).toHaveLength(2)
  })

  it('tells a phone that was revoked from a machine that cannot be reached', async () => {
    const h = fakeHost()
    const auth = createHostAuth(h.host)
    const far = codeOf(auth.token())
    h.say({ type: 'token', id: 1, error: 'offline' })
    expect(await far).toBe('mobile.macOffline')
    const no = auth.token()
    h.say({ type: 'token', id: 2, error: 'refused' })
    await expect(no).rejects.toBeInstanceOf(AuthRefusedError)
  })

  it('knows no device, pairs nothing and asks for nothing once it is forgotten', async () => {
    const h = fakeHost()
    const auth = createHostAuth(h.host)
    await auth.load()
    expect(auth.paired()).toBe(true)
    expect(auth.deviceId()).toBeNull()
    await expect(auth.pair('ABCD1234', 'iPhone', 'phone')).rejects.toThrow()
    await auth.forget()
    expect(auth.paired()).toBe(false)
    await expect(auth.token()).rejects.toBeInstanceOf(AuthRefusedError)
    expect(h.asked).toEqual([])
  })
})
