// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMobileController, type MobileControllerDeps } from './controller'
import { createTailscale, type Exec, type TailscaleState } from './tailscale'
import { APP_PORTS } from '../../shared/coexist'

const UP: TailscaleState = { installed: true, running: true, loginName: 'me@x.io', dnsName: 'mac.tail.ts.net' }

function setup(ts: TailscaleState = UP, mobileEnabled = false, bridgeOver: Record<string, unknown> = {}) {
  const pref = { mobileEnabled }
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
    prefs: { get: () => ({ mobileEnabled: pref.mobileEnabled }), set: (p) => void Object.assign(pref, p) },
    tailscale,
    devices,
    bridge: { port: APP_PORTS.mobile, ...bridgeOver } as MobileControllerDeps['bridge'],
    startBridge: startBridge as unknown as MobileControllerDeps['startBridge'],
    qr: async (t) => `data:image/png;base64,${t.length}`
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
        prefs: { get: () => ({ mobileEnabled: false }), set: () => {} },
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
