// Turns "Phone access" on and off: bridge + Tailscale publish, pairing and revoke.
import QRCode from 'qrcode'
import type { MobileDevice, MobilePairing, MobileStatus } from '../../shared/mobile'
import type { Bridge, BridgeOpts } from './server'
import type { TailscaleState } from './tailscale'
import { LocalizedError, encodeError } from '../../shared/i18n/errors'

export const ERR_NOT_INSTALLED = encodeError('mobile.notInstalled')
export const ERR_NOT_RUNNING = encodeError('mobile.notRunning')

const REFRESH_MS = 5 * 60 * 1000
const RESTORE_RETRY_MS = 60 * 1000
const NO_TAILSCALE: TailscaleState = { installed: false, running: false, loginName: null, dnsName: null }

export interface MobileControllerDeps {
  prefs: { get(): { mobileEnabled: boolean }; set(p: { mobileEnabled: boolean }): void }
  tailscale: {
    status(): Promise<TailscaleState>
    publish(port: number): Promise<string>
    /** Turns the port off only while it still proxies to this bridge port. */
    unpublish(port: number): Promise<void>
  }
  devices: {
    startPairing(): { code: string; expiresAt: number }
    list(): MobileDevice[]
    revoke(id: string): void
  }
  /** Everything the bridge needs except the owner login, which the controller supplies. */
  bridge: Omit<BridgeOpts, 'ownerLogin'>
  startBridge: (opts: BridgeOpts) => Promise<Bridge>
  qr?: (text: string) => Promise<string>
  refreshMs?: number
  restoreRetryMs?: number
}

export function createMobileController(deps: MobileControllerDeps) {
  const qr = deps.qr ?? ((t: string) => QRCode.toDataURL(t, { margin: 1, width: 320 }))
  let enabled = false
  let url: string | null = null
  let error: string | null = null
  let tailscale: TailscaleState = NO_TAILSCALE
  let bridge: Bridge | null = null
  // True while this run's publish is live (set after publish, cleared by turnOff / an unpublishing stop).
  let published = false
  let timer: ReturnType<typeof setInterval> | null = null
  let retry: ReturnType<typeof setInterval> | null = null
  // Serialises enable/disable so quick toggles cannot interleave.
  let chain: Promise<unknown> = Promise.resolve()

  function stopRetry(): void {
    if (retry) clearInterval(retry)
    retry = null
  }

  /** Pref on but not up (e.g. Tailscale not running yet at login): try again until it works. */
  function startRetry(): void {
    if (retry) return
    retry = setInterval(() => {
      if (enabled || !deps.prefs.get().mobileEnabled) return stopRetry()
      void enqueue(async () => {
        if (enabled || !deps.prefs.get().mobileEnabled || !retry) return
        await turnOn()
        // Not installed will not fix itself while the app runs: the switch or the next start tries again.
        if (enabled || !tailscale.installed) stopRetry()
      })
    }, deps.restoreRetryMs ?? RESTORE_RETRY_MS)
    retry.unref?.()
  }

  const snapshot = (): MobileStatus => ({ enabled, url, tailscale, error })

  async function refresh(): Promise<TailscaleState> {
    try {
      tailscale = await deps.tailscale.status()
    } catch {
      tailscale = NO_TAILSCALE
    }
    return tailscale
  }

  async function stopBridge(): Promise<void> {
    if (timer) clearInterval(timer)
    timer = null
    const b = bridge
    bridge = null
    if (b) await b.close().catch(() => undefined)
  }

  async function turnOn(): Promise<void> {
    error = null
    const ts = await refresh()
    if (!ts.installed || !ts.running) {
      enabled = false
      url = null
      error = ts.installed ? ERR_NOT_RUNNING : ERR_NOT_INSTALLED
      return
    }
    try {
      await stopBridge()
      bridge = await deps.startBridge({ ...deps.bridge, ownerLogin: () => tailscale.loginName })
      url = await deps.tailscale.publish(bridge.port)
      published = true
      enabled = true
      timer = setInterval(() => void refresh(), deps.refreshMs ?? REFRESH_MS)
      timer.unref?.()
    } catch (e) {
      await stopBridge()
      enabled = false
      url = null
      error = e instanceof Error ? e.message : encodeError('mobile.turnOnFailed')
    }
  }

  async function turnOff(): Promise<void> {
    await stopBridge()
    try {
      await deps.tailscale.unpublish(deps.bridge.port)
      published = false
      error = null
    } catch (e) {
      error = e instanceof Error ? e.message : encodeError('mobile.turnOffFailed')
    }
    enabled = false
    url = null
  }

  const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn, fn)
    chain = run.catch(() => undefined)
    return run
  }

  return {
    status: async (): Promise<MobileStatus> => {
      if (!enabled) await refresh()
      return snapshot()
    },
    /** App start: restore the saved switch. A failure keeps the pref, so the next launch tries again. */
    start: (): Promise<void> => {
      if (!deps.prefs.get().mobileEnabled) return Promise.resolve()
      return enqueue(async () => {
        await turnOn()
        if (!enabled && tailscale.installed) startRetry()
      })
    },
    setEnabled: (on: boolean): Promise<MobileStatus> =>
      enqueue(async () => {
        stopRetry()
        if (on) {
          await turnOn()
          deps.prefs.set({ mobileEnabled: enabled })
        } else {
          await turnOff()
          deps.prefs.set({ mobileEnabled: false })
        }
        return snapshot()
      }),
    pairStart: async (): Promise<MobilePairing> => {
      if (!enabled || !url) throw new LocalizedError('mobile.phoneOff')
      const { code, expiresAt } = deps.devices.startPairing()
      const pairUrl = `${url}#pair`
      return { code, expiresAt, url: pairUrl, qrDataUrl: await qr(pairUrl) }
    },
    devices: async (): Promise<MobileDevice[]> => deps.devices.list(),
    revoke: async (id: string): Promise<void> => deps.devices.revoke(String(id)),
    anyVisible: (): boolean => bridge?.anyVisible() ?? false,
    isEnabled: (): boolean => enabled,
    /** Devices whose open app is visible right now (they get the in-app update, not a push). */
    visibleDeviceIds: (): Set<string> => (enabled && bridge ? bridge.visibleDeviceIds() : new Set<string>()),
    /**
     * App quit: stop the bridge. Without `unpublish` the Tailscale publish is left as is (the bridge answers 502
     * until next start); with it, the port this run published is turned off too (errors swallowed).
     */
    stop: (opts?: { unpublish?: boolean }): Promise<void> => {
      stopRetry()
      return enqueue(async () => {
        await stopBridge()
        if (opts?.unpublish && published) {
          published = false
          await deps.tailscale.unpublish(deps.bridge.port).catch(() => undefined)
        }
      })
    }
  }
}

export type MobileController = ReturnType<typeof createMobileController>
