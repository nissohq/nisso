// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMobileController, type MobileControllerDeps } from './controller'
import { createTailscale, type Exec, type TailscaleState } from './tailscale'
import { APP_PORTS } from '../../shared/coexist'
import type { MobileStatus } from '../../shared/mobile'
import type { DoorView } from '../../shared/sharing-host'

const UP: TailscaleState = { installed: true, running: true, loginName: 'me@x.io', dnsName: 'mac.tail.ts.net' }

function setup(ts: TailscaleState = UP, mobileEnabled = false, bridgeOver: Record<string, unknown> = {}, over: Partial<MobileControllerDeps> = {}) {
  const pref = { mobileEnabled, mobilePublic: false }
  const bridge = { port: APP_PORTS.mobile, close: vi.fn(async () => {}), anyVisible: vi.fn(() => false), visibleDeviceIds: vi.fn(() => new Set(['d1'])) }
  const startBridge = vi.fn(async (_o: unknown) => bridge)
  const tailscale = {
    status: vi.fn(async () => ts),
    publish: vi.fn(async () => `https://mac.tail.ts.net:${APP_PORTS.tailscaleHttps}/`),
    unpublish: vi.fn(async () => {})
  }
  const devices = {
    startPairing: vi.fn(() => ({ code: 'ABCD1234', expiresAt: 123 })),
    list: vi.fn(() => []),
    revoke: vi.fn()
  }
  const deps: MobileControllerDeps = {
    prefs: { get: () => ({ ...pref }), set: (p) => void Object.assign(pref, p) },
    tailscale,
    devices,
    bridge: { port: APP_PORTS.mobile, ...bridgeOver } as MobileControllerDeps['bridge'],
    startBridge: startBridge as unknown as MobileControllerDeps['startBridge'],
    qr: async (t) => `data:image/png;base64,${t.length}`,
    ...over
  }
  return { c: createMobileController(deps), pref, bridge, startBridge, tailscale, devices }
}

describe('mobile controller', () => {
  it('isEnabled follows enable and disable', async () => {
    const { c } = setup()
    expect(c.isEnabled()).toBe(false)
    await c.setEnabled(true)
    expect(c.isEnabled()).toBe(true)
    await c.setEnabled(false)
    expect(c.isEnabled()).toBe(false)
  })

  it('visibleDeviceIds is empty when off and comes from the bridge when on', async () => {
    const { c } = setup()
    expect(c.visibleDeviceIds().size).toBe(0)
    await c.setEnabled(true)
    expect([...c.visibleDeviceIds()]).toEqual(['d1'])
    await c.setEnabled(false)
    expect(c.visibleDeviceIds().size).toBe(0)
  })

  it('push options reach startBridge', async () => {
    const push = { publicKey: () => 'k', subscribe: vi.fn(), unsubscribe: vi.fn(), test: vi.fn(async () => {}) }
    const { c, startBridge } = setup(UP, false, { push })
    await c.setEnabled(true)
    expect((startBridge.mock.calls[0][0] as { push?: unknown }).push).toBe(push)
  })

  it('enable publishes and starts, disable unpublishes and stops', async () => {
    const { c, pref, bridge, startBridge, tailscale } = setup()
    const on = await c.setEnabled(true)
    expect(startBridge).toHaveBeenCalledOnce()
    expect(tailscale.publish).toHaveBeenCalledWith(APP_PORTS.mobile)
    expect(on).toMatchObject({ enabled: true, url: `https://mac.tail.ts.net:${APP_PORTS.tailscaleHttps}/`, error: null })
    expect(pref.mobileEnabled).toBe(true)
    const off = await c.setEnabled(false)
    expect(tailscale.unpublish).toHaveBeenCalledWith(APP_PORTS.mobile)
    expect(bridge.close).toHaveBeenCalled()
    expect(off).toMatchObject({ enabled: false, url: null })
    expect(pref.mobileEnabled).toBe(false)
  })

  it('tailscale stopped -> enabled false with the Hungarian error', async () => {
    const { c, startBridge, pref } = setup({ ...UP, running: false })
    expect(await c.setEnabled(true)).toMatchObject({ enabled: false, error: '⟦mobile.notRunning⟧{}' })
    expect(startBridge).not.toHaveBeenCalled()
    expect(pref.mobileEnabled).toBe(false)
  })

  it('tailscale missing -> not installed error', async () => {
    const { c } = setup({ installed: false, running: false, loginName: null, dnsName: null })
    expect((await c.setEnabled(true)).error).toBe('⟦mobile.notInstalled⟧{}')
  })

  it('a failed publish closes the bridge and reports the error', async () => {
    const { c, bridge, tailscale } = setup()
    tailscale.publish.mockRejectedValueOnce(new Error('Tailscale serve did not start: x'))
    expect(await c.setEnabled(true)).toMatchObject({ enabled: false, error: 'Tailscale serve did not start: x' })
    expect(bridge.close).toHaveBeenCalled()
  })

  it('enabled pref restores on start', async () => {
    const { c, startBridge, tailscale } = setup(UP, true)
    await c.start()
    expect(startBridge).toHaveBeenCalledOnce()
    expect(tailscale.publish).toHaveBeenCalled()
    expect((await c.status()).enabled).toBe(true)
  })

  it('start does nothing when the pref is off', async () => {
    const { c, startBridge } = setup()
    await c.start()
    expect(startBridge).not.toHaveBeenCalled()
  })

  it('ownerLogin comes from the cached tailscale login', async () => {
    const { c, startBridge } = setup()
    await c.setEnabled(true)
    const opts = startBridge.mock.calls[0][0] as { ownerLogin: () => string | null }
    expect(opts.ownerLogin()).toBe('me@x.io')
  })

  it('pairStart returns url with #pair and a data: QR', async () => {
    const { c } = setup()
    await c.setEnabled(true)
    const p = await c.pairStart()
    expect(p).toMatchObject({ code: 'ABCD1234', expiresAt: 123, url: `https://mac.tail.ts.net:${APP_PORTS.tailscaleHttps}/#pair` })
    expect(p.qrDataUrl.startsWith('data:')).toBe(true)
  })

  it('pairStart refuses while off; revoke and devices delegate; anyVisible follows the bridge', async () => {
    const { c, devices, bridge } = setup()
    await expect(c.pairStart()).rejects.toThrow()
    expect(c.anyVisible()).toBe(false)
    await c.setEnabled(true)
    bridge.anyVisible.mockReturnValue(true)
    expect(c.anyVisible()).toBe(true)
    await c.revoke('d1')
    expect(devices.revoke).toHaveBeenCalledWith('d1')
    expect(await c.devices()).toEqual([])
  })

  it('a tailscale serve that never returns does not wedge the queue', async () => {
    vi.useFakeTimers()
    try {
      const status = JSON.stringify({ BackendState: 'Running', Self: { UserID: 1, DNSName: 'mac.tail.ts.net.' }, User: { '1': { LoginName: 'me@x.io' } } })
      const served = JSON.stringify({ Web: { [`mac.tail.ts.net:${APP_PORTS.tailscaleHttps}`]: { Handlers: { '/': { Proxy: `http://127.0.0.1:${APP_PORTS.mobile}` } } } } })
      const exec = vi.fn<Exec>((_f, args) =>
        args[0] === 'status' ? Promise.resolve({ stdout: status }) : args[1] === 'status' ? Promise.resolve({ stdout: served }) : new Promise(() => {})
      )
      const { startBridge, bridge } = setup()
      const real = createMobileController({
        prefs: { get: () => ({ mobileEnabled: false, mobilePublic: false }), set: () => {} },
        tailscale: createTailscale(exec, 'ts'),
        devices: { startPairing: vi.fn(), list: vi.fn(() => []), revoke: vi.fn() },
        bridge: { port: APP_PORTS.mobile } as MobileControllerDeps['bridge'],
        startBridge: startBridge as unknown as MobileControllerDeps['startBridge']
      })
      const on = real.setEnabled(true)
      await vi.advanceTimersByTimeAsync(16_000)
      expect(await on).toMatchObject({ enabled: false, error: '⟦mobile.serveTimeout⟧{"seconds":15}' })
      expect(bridge.close).toHaveBeenCalled()
      const off = real.setEnabled(false)
      await vi.advanceTimersByTimeAsync(16_000)
      expect((await off).enabled).toBe(false)
      expect(exec.mock.calls.map((x) => x[1])).toContainEqual(['serve', `--https=${APP_PORTS.tailscaleHttps}`, 'off'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('stop({unpublish:true}) unpublishes the port it published', async () => {
    const { c, tailscale, bridge } = setup()
    await c.setEnabled(true)
    await c.stop({ unpublish: true })
    expect(bridge.close).toHaveBeenCalled()
    expect(tailscale.unpublish).toHaveBeenCalledWith(APP_PORTS.mobile)
    await c.stop({ unpublish: true })
    expect(tailscale.unpublish).toHaveBeenCalledOnce()
  })

  it('stop({unpublish:true}) swallows an unpublish error and does nothing when nothing was published', async () => {
    const { c, tailscale } = setup()
    await c.stop({ unpublish: true })
    expect(tailscale.unpublish).not.toHaveBeenCalled()
    await c.setEnabled(true)
    tailscale.unpublish.mockRejectedValue(new Error('x'))
    await expect(c.stop({ unpublish: true })).resolves.toBeUndefined()
  })

  it('stop() without the flag leaves the publish', async () => {
    const { c, tailscale, bridge } = setup()
    await c.setEnabled(true)
    await c.stop()
    expect(bridge.close).toHaveBeenCalled()
    expect(tailscale.unpublish).not.toHaveBeenCalled()
  })

  describe('restore retry', () => {
    afterEach(() => vi.useRealTimers())
    const DOWN: TailscaleState = { ...UP, running: false }

    it('retries every 60 s until tailscale is up, then status is enabled with no error', async () => {
      vi.useFakeTimers()
      const { c, tailscale, startBridge } = setup(DOWN, true)
      await c.start()
      expect((await c.status()).error).toBe('⟦mobile.notRunning⟧{}')
      tailscale.status.mockResolvedValue(UP)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(startBridge).toHaveBeenCalledOnce()
      expect(await c.status()).toMatchObject({ enabled: true, error: null })
      const calls = tailscale.status.mock.calls.length
      await vi.advanceTimersByTimeAsync(120_000)
      expect(startBridge).toHaveBeenCalledOnce()
      expect(tailscale.status.mock.calls.length).toBe(calls)
      await c.stop()
    })

    it('retry stops when Tailscale is not installed', async () => {
      vi.useFakeTimers()
      const { c, tailscale, startBridge } = setup(DOWN, true)
      await c.start()
      tailscale.status.mockResolvedValue({ installed: false, running: false, loginName: null, dnsName: null })
      await vi.advanceTimersByTimeAsync(60_000)
      expect((await c.status()).error).toBe('⟦mobile.notInstalled⟧{}')
      const calls = tailscale.status.mock.calls.length
      tailscale.status.mockResolvedValue(UP)
      await vi.advanceTimersByTimeAsync(180_000)
      expect(tailscale.status.mock.calls.length).toBe(calls)
      expect(startBridge).not.toHaveBeenCalled()
    })

    it.each(['at the start', 'at the press'])('off, and Tailscale does not run %s: it is tried again until it does', async (when) => {
      vi.useFakeTimers()
      let isSet = when === 'at the start'
      const offMark = { isSet: () => isSet, set: (on: boolean) => void (isSet = on) }
      const { c, tailscale, startBridge } = setup(DOWN, false, {}, { offMark })
      await c.start()
      if (when === 'at the press') await c.setEnabled(false)
      await vi.advanceTimersByTimeAsync(120_000)
      expect([isSet, tailscale.unpublish.mock.calls.length > 1]).toEqual([true, false])
      tailscale.status.mockResolvedValue(UP)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(isSet).toBe(false)
      expect(tailscale.unpublish).toHaveBeenCalled()
      const calls = tailscale.status.mock.calls.length
      await vi.advanceTimersByTimeAsync(180_000)
      expect(tailscale.status.mock.calls.length).toBe(calls)
      expect(startBridge).not.toHaveBeenCalled()
    })

    it('toggling off stops the retries', async () => {
      vi.useFakeTimers()
      const { c, tailscale, startBridge } = setup(DOWN, true)
      await c.start()
      await c.setEnabled(false)
      tailscale.status.mockResolvedValue(UP)
      await vi.advanceTimersByTimeAsync(180_000)
      expect(startBridge).not.toHaveBeenCalled()
    })

    it('stop() stops the retries', async () => {
      vi.useFakeTimers()
      const { c, tailscale, startBridge } = setup(DOWN, true)
      await c.start()
      await c.stop()
      tailscale.status.mockResolvedValue(UP)
      await vi.advanceTimersByTimeAsync(180_000)
      expect(startBridge).not.toHaveBeenCalled()
    })
  })
})

describe('the public switch', () => {
  const PUBLIC = 'https://mac.tail.ts.net:10000'
  const TAILNET = `https://mac.tail.ts.net:${APP_PORTS.tailscaleHttps}/`
  const tick = () => new Promise((r) => setTimeout(r, 5))

  /** A door that does as it is told; `view` is what the test says it has come to. */
  function withDoor(o: { enabled?: boolean; publicOn?: boolean; here?: boolean | null } = {}) {
    const calls: string[] = []
    const door = {
      now: { state: 'closed', address: null, problem: null } as DoorView,
      up: vi.fn(() => void calls.push('up')),
      down: vi.fn(async () => {
        calls.push('down')
        await tick()
        door.now = { state: 'closed', address: null, problem: null }
        calls.push('is down')
      }),
      view: () => door.now, origin: () => (door.now.state === 'closed' ? null : PUBLIC), retry: vi.fn(), wake: vi.fn(), isUp: () => false,
      left: vi.fn((): ReturnType<NonNullable<MobileControllerDeps['door']>['left']> => null)
    }
    let here: boolean | null = o.here === undefined ? (o.publicOn ?? false) : o.here
    const record = {
      knowsMac: vi.fn(async () => here !== null), isOnHere: () => here, setOnHere: vi.fn((on: boolean) => void (here = on)),
      isBroken: () => false, repair: vi.fn(async () => undefined)
    }
    const home = { isGuest: false }
    const told: MobileStatus[] = []
    const all = setup(UP, o.enabled, {}, { door, doorRecord: record, isGuest: () => home.isGuest, changed: (s) => void told.push(s) })
    all.pref.mobilePublic = o.publicOn ?? false
    all.bridge.close.mockImplementation(async () => void calls.push('bridge closed'))
    const open = () => {
      door.now = { state: 'open', address: PUBLIC, problem: null }
      all.c.doorChanged()
    }
    return { ...all, door, calls, home, told, open, isHere: () => here, isNow: (is: boolean | null) => void (here = is), record }
  }

  it('the public switch opens the door only while phone access is on', async () => {
    const { c, door, pref, bridge, isHere } = withDoor()
    expect(await c.setPublic(true)).toMatchObject({ enabled: false, publicOn: true, door: { state: 'closed' } })
    expect([pref.mobilePublic, isHere()]).toEqual([true, true])
    expect(door.up).not.toHaveBeenCalled()
    await c.setEnabled(true)
    expect(door.up).toHaveBeenCalledExactlyOnceWith(bridge)
    expect(await c.setPublic(false)).toMatchObject({ enabled: true, publicOn: false })
    expect(door.down).toHaveBeenCalled()
    expect([pref.mobilePublic, isHere()]).toEqual([false, false])
    await c.setPublic(true)
    expect(door.up).toHaveBeenCalledTimes(2)
  })

  it('turning phone access off closes the door before the bridge', async () => {
    const { c, calls, pref } = withDoor({ enabled: true, publicOn: true })
    await c.start()
    calls.length = 0
    const off = c.setEnabled(false)
    expect(calls).toEqual(['down']) // at once, whatever the queue is doing
    await off
    expect(calls).toEqual(['down', 'is down', 'bridge closed'])
    expect(pref).toEqual({ mobileEnabled: false, mobilePublic: true })
  })

  it('a door that failed leaves the tailnet address and enabled as they are', async () => {
    const { c, door } = withDoor({ enabled: true, publicOn: true })
    await c.start()
    const before = await c.status()
    door.now = { state: 'failed', address: null, problem: { code: 'notAllowed', link: 'https://login.tailscale.com/f/x' } }
    c.doorChanged()
    expect(await c.status()).toEqual({ ...before, door: door.now })
    expect(before).toMatchObject({ enabled: true, url: TAILNET, error: null })
    expect((await c.pairStart()).url).toBe(`${TAILNET}#pair`)
  })

  it('the pairing link leads to the public address once it is open, and to the tailnet before', async () => {
    const { c, open, door } = withDoor()
    await c.setEnabled(true)
    await c.setPublic(true)
    door.now = { state: 'opening', address: null, problem: null }
    expect((await c.pairStart()).url).toBe(`${TAILNET}#pair`)
    open()
    const p = await c.pairStart()
    expect(p).toMatchObject({ code: 'ABCD1234', url: `${PUBLIC}/pair#code=ABCD-1234` })
    expect(p.qrDataUrl).toBe(`data:image/png;base64,${p.url.length}`)
    // Switched off, but not closed yet: nobody is sent there any more.
    const off = c.setPublic(false)
    expect((await c.pairStart()).url).toBe(`${TAILNET}#pair`)
    expect(c.publicOrigin()).toBeNull()
    await off
  })

  it('a switch that came over from another machine opens nothing and is off', async () => {
    const { c, door, pref } = withDoor({ enabled: true, publicOn: true, here: false })
    await c.start()
    expect(door.up).not.toHaveBeenCalled()
    expect(pref).toEqual({ mobileEnabled: true, mobilePublic: false })
    expect(await c.status()).toMatchObject({ enabled: true, publicOn: false, door: { state: 'closed' } })
  })

  it('pressed on this Mac, it opens at the next start', async () => {
    const { c, door, pref, calls } = withDoor({ enabled: true, publicOn: true })
    await c.start()
    expect(door.up).toHaveBeenCalledOnce()
    await c.status()
    expect(calls).toEqual(['up']) // what is there from before is not taken down first
    expect(pref.mobilePublic).toBe(true)
  })

  it('a switch that cannot be kept is not on; off is off all the same', async () => {
    const { c, door, record, pref } = withDoor({ enabled: true })
    await c.start()
    record.setOnHere.mockImplementationOnce(() => { throw new Error('disk full') })
    await expect(c.setPublic(true)).rejects.toThrow('disk full')
    expect(door.up).not.toHaveBeenCalled()
    expect([pref.mobilePublic, (await c.status()).publicOn]).toEqual([false, false])
    await c.setPublic(true)
    door.down.mockClear()
    record.setOnHere.mockImplementationOnce(() => { throw new Error('disk full') })
    await expect(c.setPublic(false)).rejects.toThrow('disk full')
    expect(door.down).toHaveBeenCalled()
    expect([pref.mobilePublic, (await c.status()).publicOn]).toEqual([false, false])
  })

  it('a guest of another home: it closes at once, is not offered, and comes back by itself', async () => {
    const { c, door, home, told } = withDoor({ enabled: true, publicOn: true })
    await c.start()
    home.isGuest = true
    c.homeChanged()
    expect(door.down).toHaveBeenCalledOnce()
    expect(c.publicOrigin()).toBeNull()
    expect(told.at(-1)).not.toHaveProperty('door')
    expect(await c.status()).not.toHaveProperty('door')
    await expect(c.setPublic(true)).rejects.toThrow('⟦mobile.publicNotHere⟧')
    expect(door.up).toHaveBeenCalledOnce()
    home.isGuest = false
    c.homeChanged()
    expect(door.up).toHaveBeenCalledTimes(2)
  })

  it('as a guest it can still be switched off', async () => {
    const { c, home, pref } = withDoor({ enabled: true, publicOn: true })
    home.isGuest = true
    await c.start()
    await c.setPublic(false)
    expect(pref.mobilePublic).toBe(false)
  })

  it('a wake looks again whether this is a guest', async () => {
    const { c, door, home } = withDoor({ enabled: true, publicOn: true })
    await c.start()
    c.wake()
    expect(door.wake).toHaveBeenCalledOnce()
    home.isGuest = true
    c.wake()
    expect(door.down).toHaveBeenCalledOnce()
  })

  it('without a door there is none to switch on', async () => {
    const { c, pref } = setup(UP, true)
    await c.start()
    expect(await c.status()).not.toHaveProperty('door')
    await expect(c.setPublic(true)).rejects.toThrow('⟦mobile.publicNotHere⟧')
    expect(pref.mobilePublic).toBe(false)
  })

  it('pressed on while phone access is still coming up, it waits for that', async () => {
    const { c, door, tailscale } = withDoor()
    let published!: (url: string) => void
    tailscale.publish.mockImplementationOnce(() => new Promise((r) => (published = r)))
    const on = c.setEnabled(true)
    await tick()
    await c.setPublic(true)
    expect(door.up).not.toHaveBeenCalled()
    published(TAILNET)
    await on
    expect(door.up).toHaveBeenCalledOnce()
  })

  it('phone access that is put up anew closes the door before its bridge, and opens it for the next', async () => {
    const { c, calls } = withDoor({ enabled: true, publicOn: true })
    await c.start()
    calls.length = 0
    await c.setEnabled(true)
    expect(calls).toEqual(['down', 'is down', 'bridge closed', 'up'])
  })

  it('phone access that does not come up opens no door', async () => {
    const { c, door, tailscale } = withDoor({ enabled: true, publicOn: true })
    tailscale.publish.mockRejectedValue(new Error('no'))
    await c.start()
    expect(door.up).not.toHaveBeenCalled()
    expect(door.down).toHaveBeenCalled()
    await c.stop()
  })

  it('the retry reaches a door that should be open, and one that could not be taken back', async () => {
    const { c, door } = withDoor({ enabled: true, publicOn: true })
    await c.start()
    await c.doorRetry()
    expect(door.retry).toHaveBeenCalledOnce()
    await c.setPublic(false)
    door.down.mockClear()
    await c.doorRetry()
    expect(door.down).not.toHaveBeenCalled()
    door.left.mockReturnValue({ code: 'unpublish', text: 'x' })
    expect(await c.status()).toMatchObject({ publicOn: false, doorLeft: { code: 'unpublish', text: 'x' } })
    await c.doorRetry()
    expect(door.down).toHaveBeenCalledOnce()
    expect(door.retry).toHaveBeenCalledOnce()
  })

  it('off is stored at the press, and an earlier press that ends later does not overrule it', async () => {
    const { c, pref, tailscale } = withDoor({ enabled: true, publicOn: true })
    await c.start()
    let gone!: () => void
    tailscale.unpublish.mockImplementationOnce(() => new Promise<void>((r) => (gone = r)))
    const off = c.setEnabled(false)
    expect(pref.mobileEnabled).toBe(false)
    await tick()
    await tick()
    gone()
    await off
    let published!: (url: string) => void
    tailscale.publish.mockImplementationOnce(() => new Promise((r) => (published = r)))
    const on = c.setEnabled(true)
    await tick()
    let seen: boolean | undefined
    tailscale.unpublish.mockImplementationOnce(async () => void (seen = pref.mobileEnabled))
    const last = c.setEnabled(false)
    published(TAILNET)
    await Promise.all([on, last])
    expect([seen, pref.mobileEnabled]).toEqual([false, false])
  })

  it('what is pressed while it is still being told whether this is the same Mac counts', async () => {
    for (const how of ['public off', 'phone off', 'phone on', 'quit'] as const) {
      const { c, door, pref, record, startBridge } = withDoor({ enabled: how !== 'phone on', publicOn: true })
      let known!: (is: boolean) => void
      record.knowsMac.mockImplementationOnce(() => new Promise((r) => (known = r)))
      const started = c.start()
      const pressed = how === 'public off' ? c.setPublic(false) : how === 'quit' ? c.stop() : c.setEnabled(how === 'phone on')
      await tick()
      expect(door.up, how).not.toHaveBeenCalled()
      known(true)
      await Promise.all([started, pressed])
      expect(door.up, how).toHaveBeenCalledTimes(how === 'phone on' ? 1 : 0)
      expect(startBridge, how).toHaveBeenCalledTimes(how === 'phone on' || how === 'public off' ? 1 : 0)
      expect(pref, how).toEqual({ mobileEnabled: how !== 'phone off', mobilePublic: how !== 'public off' })
      await c.stop()
    }
  })

  it('what is open from before is not taken down while that is being told', async () => {
    const { c, calls, record } = withDoor({ enabled: true, publicOn: true })
    let known!: (is: boolean) => void
    record.knowsMac.mockImplementationOnce(() => new Promise((r) => (known = r)))
    const started = c.start()
    await c.status()
    known(true)
    await started
    expect(calls).toEqual(['up'])
  })

  it('pressed off while it is still being told whether this Mac can be known, it stays off', async () => {
    const { c, door, pref, record } = withDoor({ enabled: true })
    await c.start()
    let known!: (is: boolean) => void
    record.knowsMac.mockImplementationOnce(() => new Promise((r) => (known = r)))
    const on = c.setPublic(true)
    const off = c.setPublic(false)
    known(true)
    await Promise.all([on, off])
    expect([pref.mobilePublic, (await c.status()).publicOn, door.up.mock.calls.length]).toEqual([false, false, 0])
  })

  it('says that the address is being taken back, from the press until it is done', async () => {
    const { c, told } = withDoor({ enabled: true, publicOn: true })
    await c.start()
    const off = c.setPublic(false)
    await Promise.resolve()
    expect(told.at(-1)).toMatchObject({ publicOn: false, doorClosing: true })
    expect((await c.status()).doorClosing).toBe(true)
    expect(await off).not.toHaveProperty('doorClosing')
    expect(told.at(-1)).not.toHaveProperty('doorClosing')
    // Nothing is open any more, so nothing is being closed.
    const again = c.setPublic(false)
    expect(await c.status()).not.toHaveProperty('doorClosing')
    await again
  })

  it('phone access going off takes it back too, and pressed on again meanwhile it is not closing', async () => {
    const { c, told, door } = withDoor({ enabled: true, publicOn: true })
    await c.start()
    const off = c.setPublic(false)
    await c.setPublic(true)
    expect(told.at(-1)).toMatchObject({ publicOn: true })
    expect(told.at(-1)).not.toHaveProperty('doorClosing')
    await off
    const all = c.setEnabled(false)
    await Promise.resolve()
    expect(told.at(-1)).toMatchObject({ enabled: true, publicOn: true, doorClosing: true })
    expect(await all).not.toHaveProperty('doorClosing')
    door.left.mockReturnValue({ code: 'unpublish', text: 'x' })
    await c.doorRetry()
    expect(told.at(-1)).toMatchObject({ doorClosing: true })
    await vi.waitFor(() => expect(told.at(-1)).not.toHaveProperty('doorClosing'))
  })

  it('a switch that went back to off says so until it is pressed', async () => {
    const { c, told } = withDoor({ enabled: true, publicOn: true, here: false })
    await c.start()
    expect(told.at(-1)).toMatchObject({ publicOn: false, publicWentOff: true })
    expect((await c.setPublic(true)).publicWentOff).toBeUndefined()
    await c.setPublic(false)
    const other = withDoor({ enabled: true })
    await other.c.start()
    expect(await other.c.status()).not.toHaveProperty('publicWentOff')
  })

  describe('while this Mac cannot be told', () => {
    beforeEach(() => void vi.useFakeTimers())
    afterEach(() => void vi.useRealTimers())
    const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)
    async function unknown() {
      const all = withDoor({ enabled: true, publicOn: true, here: null })
      const started = all.c.start()
      await pass(100)
      await started
      return all
    }

    it('the door stays closed, nothing is written, and it opens by itself once it can be told', async () => {
      const { c, door, pref, record, isNow, told } = await unknown()
      expect(door.up).not.toHaveBeenCalled()
      expect(door.down).toHaveBeenCalled() // what a crash left
      expect([pref, record.setOnHere.mock.calls]).toEqual([{ mobileEnabled: true, mobilePublic: true }, []])
      expect(told.at(-1)).toMatchObject({ enabled: true, publicOn: true, publicUnchecked: true })
      expect(told.at(-1)).not.toHaveProperty('publicWentOff')
      isNow(true)
      await pass(2000)
      expect(door.up).toHaveBeenCalledOnce()
      expect(told.at(-1)).not.toHaveProperty('publicUnchecked')
      const asked = record.knowsMac.mock.calls.length
      await pass(10 * 60_000)
      expect(record.knowsMac).toHaveBeenCalledTimes(asked)
    })

    it('it is asked again a few times at once, and then each minute, and never opens without an answer', async () => {
      const { c, door, pref, record } = await unknown()
      await pass(30_000)
      expect(record.knowsMac).toHaveBeenCalledTimes(4)
      await pass(10 * 60_000)
      expect(record.knowsMac).toHaveBeenCalledTimes(14)
      c.wake()
      c.homeChanged()
      await c.setEnabled(true)
      await c.status()
      expect([door.up.mock.calls.length, pref.mobilePublic]).toEqual([0, true])
    })

    it('it turns out to be another Mac: the switch goes off, and says so', async () => {
      const { c, door, pref, isNow, isHere, told } = await unknown()
      isNow(false)
      await pass(2000)
      expect([door.up.mock.calls.length, pref.mobilePublic, isHere()]).toEqual([0, false, false])
      expect(told.at(-1)).toMatchObject({ publicOn: false, publicWentOff: true })
      expect(await c.status()).not.toHaveProperty('publicUnchecked')
    })

    it.each(['public off', 'phone off', 'quit'] as const)('%s: an answer that comes later opens nothing', async (how) => {
      const { c, door, pref, isNow, isHere } = await unknown()
      const done = how === 'public off' ? c.setPublic(false) : how === 'phone off' ? c.setEnabled(false) : c.stop()
      await pass(100)
      await done
      if (how === 'public off') expect(isHere()).toBe(false)
      else isNow(how === 'phone off') // quitting, not even a "no" is written any more
      await pass(10 * 60_000)
      expect(door.up).not.toHaveBeenCalled()
      expect(await c.status()).not.toHaveProperty('publicWentOff')
      expect(pref).toEqual({ mobileEnabled: how !== 'phone off', mobilePublic: how !== 'public off' })
    })

    it('a press "on" is refused, and it goes on asking', async () => {
      const { c, door, pref, isNow } = await unknown()
      await expect(c.setPublic(true)).rejects.toThrow('⟦mobile.publicNotHere⟧')
      expect(pref.mobilePublic).toBe(true)
      isNow(true)
      await pass(2000)
      expect(door.up).toHaveBeenCalledOnce()
    })
  })

  it('tells what changed, and each state once', async () => {
    const { c, told, open } = withDoor()
    await c.setEnabled(true)
    await c.setPublic(true)
    open()
    const n = told.length
    expect(told.at(-1)).toMatchObject({ enabled: true, publicOn: true, door: { state: 'open', address: PUBLIC } })
    c.doorChanged()
    c.doorChanged()
    expect(told).toHaveLength(n)
  })

  it('the app quits: the door is closed before the bridge, and nothing opens it again', async () => {
    const { c, calls, door } = withDoor({ enabled: true, publicOn: true })
    await c.start()
    const stopped = c.stop({ unpublish: true })
    expect(calls.at(-1)).toBe('down')
    await stopped
    expect(calls.indexOf('is down')).toBeLessThan(calls.indexOf('bridge closed'))
    c.homeChanged()
    c.wake()
    expect(door.up).toHaveBeenCalledOnce()
  })

  it('the origins a phone may sign for: the address on the tailnet with its port, and the public one while it is wanted', async () => {
    const { c, open } = withDoor()
    expect(c.origins()).toEqual([])
    await c.setEnabled(true)
    expect(c.origins()).toEqual([TAILNET.slice(0, -1)])
    await c.setPublic(true)
    open()
    expect(c.origins()).toEqual([PUBLIC, TAILNET.slice(0, -1)])
    await c.setPublic(false)
    expect(c.origins()).toEqual([TAILNET.slice(0, -1)])
  })
})
