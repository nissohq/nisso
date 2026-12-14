import { describe, expect, it, vi } from 'vitest'
import { HoldClock } from './hold'
import { BrowserService, type Views } from './service'

function setup(pending: { id: string; profile: string } | null = { id: 'tk_1', profile: 'p' }, registrar: any = null) {
  const views = { forget: vi.fn(async () => undefined), tabs: () => [], cursor: () => ({ x: 1, y: 2 }), frozenPicture: () => undefined, attach: vi.fn(), freeze: vi.fn(), createTab: vi.fn(), closeTab: vi.fn(), selectTab: vi.fn(), navigate: vi.fn(), nav: vi.fn(), typeText: vi.fn(), clearData: vi.fn() } as unknown as Views
  let now = 0
  let svc: BrowserService
  const hold = new HoldClock((p) => svc?.changed(p), { now: () => now, setTimer: () => 0 as never, clearTimer: () => undefined })
  let current = (pending ?? undefined) as any
  const takeover = { pending: () => current, get: (id: string) => (current?.id === id ? current : undefined), answer: vi.fn(async () => void (current = undefined)), forget: vi.fn() }
  const disconnect = vi.fn()
  const rotate = vi.fn()
  const drop = vi.fn()
  const flags = new Map<string, boolean>()
  svc = new BrowserService({ views, hold, takeover: takeover as any, registrar, stored: { get: (p) => flags.get(p) ?? false, set: (p, on) => void flags.set(p, on) }, disconnect, rotate, drop, profiles: () => [...flags.keys()], now: () => now })
  const replace = (next: any) => {
    current = next
    svc.changed('p')
  }
  return { svc, hold, takeover, disconnect, rotate, drop, flags, views, replace, tick: (ms: number) => (now += ms) }
}

describe('BrowserService', () => {
  it('Take over then Hand back answers the pending takeover done', async () => {
    const t = setup()
    await t.svc.hold('p', true)
    expect(t.svc.state('p').control).toBe('user-explicit')
    expect(t.svc.state('p').botCursor).toBeUndefined()
    await t.svc.hold('p', false)
    expect(t.takeover.answer).toHaveBeenCalledWith('tk_1', 'done')
    expect(t.svc.state('p').control).toBe('bot')
  })

  it('a plain Take over without a request answers nothing', async () => {
    const t = setup(null)
    await t.svc.hold('p', true)
    await t.svc.hold('p', false)
    expect(t.takeover.answer).not.toHaveBeenCalled()
  })

  it('without a registrar the switch is local only; off drops the relay clients', async () => {
    const t = setup(null)
    expect((await t.svc.setEnabled('p', true)).enabled).toBe(true)
    expect((await t.svc.setEnabled('p', false)).enabled).toBe(false)
    expect(t.disconnect).toHaveBeenCalledWith('p')
  })

  it('Anna’s own navigation is an implicit hold', async () => {
    const t = setup(null)
    await t.svc.navigate('p', 'x.test')
    expect(t.hold.isHeld('p')).toBe(true)
    t.tick(8_001)
    expect(t.hold.isHeld('p')).toBe(false)
  })

  it('Hand back never answers a newer request Anna did not see (R1 taken, R2 replaced it)', async () => {
    const t = setup()
    await t.svc.hold('p', true) // Take over on tk_1
    t.replace({ id: 'tk_2', profile: 'p' }) // the bot asks again: tk_1 expires, tk_2 is pending, its card hidden
    await t.svc.hold('p', false)
    expect(t.takeover.answer).not.toHaveBeenCalled()
  })

  it('a hold that timed out forgets the Take over: a later Take over + Hand back answers nothing', async () => {
    const t = setup()
    await t.svc.hold('p', true)
    t.tick(300_001)
    expect(t.hold.isHeld('p')).toBe(false) // the timer ran out (and released)
    t.svc.changed('p')
    // status-bar Take over is pressed while tk_1 is still pending: that counts as an Take over of tk_1 again
    t.replace({ id: 'tk_2', profile: 'p' })
    t.hold.take('p')
    await t.svc.hold('p', false)
    expect(t.takeover.answer).not.toHaveBeenCalled()
  })

  it('Hand back after a hold the bot already got back (implicit only) answers nothing', async () => {
    const t = setup()
    await t.svc.hold('p', true)
    t.hold.release('p')
    t.hold.personInput('p') // implicit
    await t.svc.hold('p', false)
    expect(t.takeover.answer).not.toHaveBeenCalled()
  })

  it('turning the browser off rotates the secret (latched urls die) and drops clients', async () => {
    const t = setup(null)
    await t.svc.setEnabled('p', true)
    expect(t.rotate).not.toHaveBeenCalled()
    await t.svc.setEnabled('p', false)
    expect(t.rotate).toHaveBeenCalledWith('p')
    expect(t.disconnect).toHaveBeenCalledWith('p')
  })

  it('clearing the data rotates the secret and re-registers the new url when on', async () => {
    const reg = { read: vi.fn(), set: vi.fn(async () => ({ enabled: true })) }
    const t = setup(null, reg)
    await t.svc.setEnabled('p', true)
    reg.set.mockClear()
    await t.svc.clearData('p')
    expect(t.rotate).toHaveBeenCalledWith('p')
    expect(reg.set).toHaveBeenCalledWith('p', true)
  })

  it('the relay moved to another port: every profile gets a new secret, the enabled ones are registered again', async () => {
    const reg = { read: vi.fn(), set: vi.fn(async (_p: string, on: boolean) => ({ enabled: on })) }
    const t = setup(null, reg)
    await t.svc.setEnabled('p', true)
    t.flags.set('q', false)
    reg.set.mockClear()
    await t.svc.relayMoved()
    expect(t.rotate.mock.calls.map((c) => c[0]).sort()).toEqual(['p', 'q'])
    expect(reg.set.mock.calls).toEqual([['p', true]])
  })

  it('a deleted bot: views forgotten, takeover ended, url removed, entry dropped', async () => {
    const reg = { read: vi.fn(), set: vi.fn(async (_p: string, on: boolean) => ({ enabled: on })) }
    const t = setup(null, reg)
    await t.svc.setEnabled('p', true)
    await t.svc.hold('p', true)
    reg.set.mockClear()
    await t.svc.forget('p')
    expect(t.hold.isHeld('p')).toBe(false)
    expect(t.takeover.forget).toHaveBeenCalledWith('p')
    expect(reg.set).toHaveBeenCalledWith('p', false)
    expect((t.views as any).forget).toHaveBeenCalledWith('p')
    expect(t.rotate).toHaveBeenCalledWith('p')
    expect(t.drop).toHaveBeenCalledWith('p')
  })

  it('Enter the code keeps Anna’s hold alive', () => {
    const t = setup(null)
    t.svc.typeText('p', '123456')
    expect(t.hold.control('p')).toBe('user-implicit')
  })

  it('the engine config is read at most every 30 s (tab mounts, window focus)', async () => {
    const reg = { read: vi.fn(async () => ({ enabled: true })), set: vi.fn(async (_p: string, on: boolean) => ({ enabled: on })) }
    const t = setup(null, reg)
    await t.svc.refresh('p')
    await t.svc.refresh('p')
    expect(reg.read).toHaveBeenCalledTimes(1)
    t.tick(30_001)
    await t.svc.refresh('p')
    expect(reg.read).toHaveBeenCalledTimes(2)
  })
})
