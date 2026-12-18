// Turns "Phone access" on and off: bridge + Tailscale publish, pairing and revoke; and beside that the public door, for
// phones without Tailscale. The door is open only while phone access is on, its own switch is on, and this Mac is nobody's
// guest. What is wrong with it never touches the way over Tailscale.
import QRCode from 'qrcode'
import type { MobileDevice, MobilePairing, MobileStatus } from '../../shared/mobile'
import type { Bridge, BridgeOpts } from './server'
import type { TailscaleState } from './tailscale'
import type { PublicDoor } from '../sharing/public-door'
import { LocalizedError, encodeError } from '../../shared/i18n/errors'

export const ERR_NOT_INSTALLED = encodeError('mobile.notInstalled')
export const ERR_NOT_RUNNING = encodeError('mobile.notRunning')

const REFRESH_MS = 5 * 60 * 1000
const RESTORE_RETRY_MS = 60 * 1000
/** When the Mac is asked again who it is, if it could not be told; after these as often as the restore is tried. */
const ASK_AGAIN_MS = [2_000, 5_000, 15_000]
const NO_TAILSCALE: TailscaleState = { installed: false, running: false, loginName: null, dnsName: null }

export interface MobileControllerDeps {
  prefs: {
    get(): { mobileEnabled: boolean; mobilePublic: boolean }
    set(p: { mobileEnabled?: boolean; mobilePublic?: boolean }): void
    /** A move keeps the file: what is set is not written. */
    isHeldBack?(): boolean
  }
  /** Phone access was turned off, and that is not done yet, or not in the prefs: it outlives the app. */
  offMark?: { isSet(): boolean; set(on: boolean): void }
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
  /** Absent: there is no public address to be had here. */
  door?: Pick<PublicDoor, 'up' | 'down' | 'view' | 'origin' | 'retry' | 'wake' | 'isUp' | 'left'>
  /** Whether the public switch was turned on on this very machine: the prefs move to another one, this does not. */
  doorRecord?: {
    /** To be waited for before `isOnHere` is asked or it is set on; false: this machine cannot be told from another now. */
    knowsMac(): Promise<boolean>
    /** null: it was turned on on some machine, and it cannot be told whether that is this one. */
    isOnHere(): boolean | null
    setOnHere(on: boolean): void
    /** It cannot be read, so it is not known what is published. `repair` makes sure that nothing is, and begins anew. */
    isBroken(): boolean
    repair(): Promise<void>
  }
  /** The phones that came in by the public address know another one. */
  isNewAddress?: (address: string) => boolean
  /** Whether this public address has been there for so short a time that a phone may not find it yet. */
  isFreshAddress?: (address: string) => boolean
  /** Another machine is the home: a phone pairs with that one. */
  isGuest?: () => boolean
  /** What `status` gives is another now. */
  changed?: (s: MobileStatus) => void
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

  // Both switches as they were pressed last. The door follows them at once, not when the queue gets there.
  let { mobileEnabled: phoneOn, mobilePublic: publicOn } = deps.prefs.get()
  let guest = isGuest()
  let quitting = false
  // How often each was pressed: what had to wait for something looks whether it is still the last press.
  let phonePresses = 0
  /** The last one of those that the queue has got to. */
  let phonePressDone = 0
  let publicPresses = 0
  /**
   * Whether the public switch, while it is on, was turned on on this very Mac. The door opens at `yes` only. `asking`: at the
   * start, for a moment. `unknown`: it could not be told, so it is asked again. `no`: the app turned the switch off for that.
   */
  let isThisMac: 'asking' | 'unknown' | 'yes' | 'no' = 'asking'
  /** The bridge that the door was told to open for; null: it was told to close. */
  let openFor: Bridge | null = null
  let closing: Promise<void> | null = null
  /** How many times something that was open is being closed at the moment. */
  let closings = 0
  let lastTold = ''

  function isGuest(): boolean {
    try {
      return deps.isGuest?.() ?? false
    } catch {
      return true // that cannot be told
    }
  }

  /** The door as it should be now. Resolves once it is closed, if it should be; `again`: also when it was told so before. */
  function settleDoor(again = false): Promise<void> {
    guest = isGuest()
    const { door } = deps
    if (!door) return Promise.resolve()
    const wanted = !quitting && phoneOn && enabled && publicOn && isThisMac === 'yes' && !guest ? bridge : null
    // What is there from before may be wanted in a moment.
    if (isThisMac === 'asking' && !again) return Promise.resolve()
    if (wanted) {
      if (openFor !== wanted) {
        openFor = wanted
        closing = null
        door.up(wanted)
      }
      return Promise.resolve()
    }
    const isThere = openFor !== null || door.left() !== null
    openFor = null
    if (again) closing = null
    if (closing) return closing
    closing = door.down()
    if (isThere) {
      closings++
      closing = closing.finally(() => {
        closings--
        tell()
      })
      tell()
    }
    return closing
  }

  /** The public address, only while it should be there: the moment it should not, nobody is answered or sent there. */
  const publicOrigin = (): string | null => (openFor ? (deps.door?.origin() ?? null) : null)

  function tell(): void {
    const s = snapshot()
    const text = JSON.stringify(s)
    if (text === lastTold) return
    lastTold = text
    deps.changed?.(s)
  }

  /** At the press, before anything is waited for: the app may end at any moment. Gives why it could not be kept anywhere. */
  function keepOff(): unknown {
    let isKept = false
    let why: unknown
    try {
      deps.offMark?.set(true)
      isKept = !!deps.offMark
    } catch (e) {
      why = e
    }
    try {
      deps.prefs.set({ mobileEnabled: false })
      isKept ||= !deps.prefs.isHeldBack?.()
    } catch (e) {
      why ??= e
    }
    return isKept ? undefined : why
  }

  /**
   * Takes it off the tailnet. That is done, and the mark goes, only if Tailscale runs: one that does not says that it serves
   * nothing, and serves it again once it runs. And not while the prefs do not say so, or another press waits: an "on" in between
   * would put it there again.
   */
  async function takeOff(): Promise<void> {
    const { running } = await refresh()
    await deps.tailscale.unpublish(deps.bridge.port)
    if (!running || phoneOn || phonePressDone !== phonePresses) return
    quietly(() => {
      deps.prefs.set({ mobileEnabled: false })
      if (!deps.prefs.isHeldBack?.()) deps.offMark?.set(false)
    })
  }

  /** Only an answer turns the switch off: a Mac that cannot tell who it is keeps the door closed, and is asked again. */
  async function askMac(tries = 0): Promise<void> {
    await deps.doorRecord?.knowsMac().catch(() => false)
    // A press has settled it meanwhile.
    if (quitting || isThisMac === 'yes') return
    const isOnHere = deps.doorRecord ? deps.doorRecord.isOnHere() : false
    if (isOnHere === null) {
      isThisMac = 'unknown'
      setTimeout(() => void askMac(tries + 1), ASK_AGAIN_MS[tries] ?? deps.restoreRetryMs ?? RESTORE_RETRY_MS).unref?.()
    } else if (isOnHere) isThisMac = 'yes'
    else {
      isThisMac = 'no'
      publicOn = false
      quietly(() => deps.prefs.set({ mobilePublic: false }))
      quietly(() => deps.doorRecord?.setOnHere(false))
    }
    if (tries === 0) return // the start goes on with it
    void settleDoor(isThisMac === 'no')
    tell()
  }

  function quietly(store: () => void): void {
    try {
      store()
    } catch (e) {
      console.error('[mobile] a switch could not be stored:', e instanceof Error ? e.message : e)
    }
  }

  /** Nothing of ours is on the internet after it; if the door should be open, it is opened anew. */
  async function repairRecord(): Promise<void> {
    await deps.doorRecord?.repair()
    await settleDoor(true)
    if (openFor) deps.door?.wake()
  }

  function stopRetry(): void {
    if (retry) clearInterval(retry)
    retry = null
  }

  /** Pref on but not up, or off but not seen to be gone (e.g. Tailscale not running yet at login): try again until it works. */
  function startRetry(): void {
    if (retry) return
    const isOffDue = (): boolean => !phoneOn && deps.offMark?.isSet() === true
    retry = setInterval(() => {
      if (!isOffDue() && (enabled || !deps.prefs.get().mobileEnabled)) return stopRetry()
      void enqueue(async () => {
        if (!retry) return
        if (isOffDue()) {
          const { installed, running } = await refresh()
          if (running) await takeOff().catch(() => undefined)
          if (!installed || !isOffDue()) stopRetry()
          return
        }
        if (enabled || !deps.prefs.get().mobileEnabled) return
        await turnOn()
        // Not installed will not fix itself while the app runs: the switch or the next start tries again.
        if (enabled || !tailscale.installed) stopRetry()
        tell()
      })
    }, deps.restoreRetryMs ?? RESTORE_RETRY_MS)
    retry.unref?.()
  }

  function snapshot(): MobileStatus {
    const isBroken = deps.doorRecord?.isBroken() === true
    const left = isBroken ? { code: 'recordBroken' as const, text: encodeError('mobile.doorRecordBroken') } : (deps.door?.left() ?? null)
    const door = deps.door?.view()
    const address = openFor && door?.address
    return {
      enabled, url, tailscale, error, publicOn,
      ...(door && !guest ? { door } : {}),
      ...(address && deps.isNewAddress?.(address) ? { addressChanged: true as const } : {}),
      ...(address && deps.isFreshAddress?.(address) ? { addressFresh: true as const } : {}),
      ...(closings > 0 && !openFor ? { doorClosing: true as const } : {}),
      ...(isThisMac === 'unknown' ? { publicUnchecked: true as const } : {}),
      ...(isThisMac === 'no' ? { publicWentOff: true as const } : {}),
      ...(left ? { doorLeft: { code: left.code === 'unpublish' || left.code === 'recordBroken' ? left.code : 'otherAccount', text: left.text ?? '' } } : {})
    }
  }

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
    if (!b) return
    await settleDoor()
    await b.close().catch(() => undefined)
  }

  async function turnOn(): Promise<void> {
    error = null
    const ts = await refresh()
    if (!ts.installed || !ts.running) {
      enabled = false
      url = null
      error = ts.installed ? ERR_NOT_RUNNING : ERR_NOT_INSTALLED
      void settleDoor()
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
    // Not waited for: the phones on the tailnet can come in already.
    void settleDoor()
  }

  async function turnOff(): Promise<void> {
    await stopBridge()
    try {
      await takeOff()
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
      void settleDoor()
      return snapshot()
    },
    /** App start: restore the saved switch. A failure keeps the pref, so the next launch tries again. */
    start: async (): Promise<void> => {
      ;({ mobileEnabled: phoneOn, mobilePublic: publicOn } = deps.prefs.get())
      const isOffUnfinished = deps.offMark?.isSet() ?? false
      if (isOffUnfinished) {
        phoneOn = false
        quietly(() => deps.prefs.set({ mobileEnabled: false }))
      }
      const press = phonePresses
      // On only where pref and record say so; else neither does from now on, so that a later move cannot make them agree.
      if (deps.door && publicOn) await askMac()
      else {
        isThisMac = 'yes'
        if (deps.door) quietly(() => deps.doorRecord?.setOnHere(false))
      }
      if (quitting) return
      // What a crash left is taken back, unless it is about to be opened again.
      const left = phoneOn && publicOn && !guest && !enabled ? undefined : settleDoor()
      if (press === phonePresses) {
        if (phoneOn) {
          await enqueue(async () => {
            await turnOn()
            if (!enabled && tailscale.installed) startRetry()
          })
        } else if (isOffUnfinished) {
          // Nobody asked for it now, so what fails is not said.
          await enqueue(async () => {
            await takeOff().catch(() => undefined)
            if (deps.offMark?.isSet() && !quitting) startRetry()
          })
        }
      }
      await left
      tell()
    },
    setEnabled: (on: boolean): Promise<MobileStatus> => {
      phoneOn = on
      const press = ++phonePresses
      const notKept = on ? undefined : keepOff()
      void settleDoor(!on)
      return enqueue(async () => {
        phonePressDone = press
        stopRetry()
        if (on) {
          await turnOn()
          // Pressed off meanwhile: that is what is stored.
          if (phoneOn) {
            deps.prefs.set({ mobileEnabled: enabled })
            if (enabled) deps.offMark?.set(false)
          }
        } else {
          await turnOff()
          // `doorLeft` goes on saying so when it cannot be done.
          if (deps.doorRecord?.isBroken()) await repairRecord().catch(() => undefined)
          if (deps.offMark?.isSet() && !quitting) startRetry()
        }
        tell()
        if (notKept) throw notKept
        return snapshot()
      })
    },
    /** The last press counts, at once. Off is off also when that cannot be stored, which is an error all the same. */
    setPublic: async (on: boolean): Promise<MobileStatus> => {
      const press = ++publicPresses
      const { door, doorRecord } = deps
      if (on) {
        if (!door || isGuest()) throw new LocalizedError('mobile.publicNotHere')
        if (doorRecord) {
          if (!(await doorRecord.knowsMac())) throw new LocalizedError('mobile.publicNotHere')
          if (doorRecord.isBroken()) await repairRecord()
        }
        if (press !== publicPresses) return snapshot()
        // First: without it the next start would take the switch for another machine's.
        doorRecord?.setOnHere(true)
        deps.prefs.set({ mobilePublic: true })
        publicOn = true
        isThisMac = 'yes'
        void settleDoor()
      } else {
        publicOn = false
        isThisMac = 'yes'
        const closed = settleDoor(true)
        try {
          deps.prefs.set({ mobilePublic: false })
        } finally {
          try {
            doorRecord?.setOnHere(false)
          } catch (e) {
            if (!doorRecord?.isBroken()) throw e // else it is mended below
          }
        }
        await closed
        if (doorRecord?.isBroken()) await repairRecord()
      }
      tell()
      return snapshot()
    },
    /** Rejects only when the record is damaged, and it cannot be told what is published. */
    doorRetry: async (): Promise<void> => {
      if (deps.doorRecord?.isBroken()) {
        await repairRecord()
        tell()
      } else if (openFor) deps.door?.retry()
      else if (deps.door?.left()) void settleDoor(true)
    },
    /** The door has something to tell. */
    doorChanged: tell,
    /** Another machine may be the home now. */
    homeChanged: (): void => {
      void settleDoor()
      tell()
    },
    /** The Mac woke up: Tailscale may have changed. */
    wake: (): void => {
      void settleDoor()
      deps.door?.wake()
    },
    publicOrigin,
    /** The origins a phone may sign for: the public address, and the one on the tailnet with its port. */
    origins: (): string[] => [publicOrigin(), url && new URL(url).origin].filter((x): x is string => !!x),
    pairStart: async (): Promise<MobilePairing> => {
      if (!enabled || !url) throw new LocalizedError('mobile.phoneOff')
      const { code, expiresAt } = deps.devices.startPairing()
      const to = publicOrigin() && deps.door!.view().address
      const pairUrl = to ? `${to}/pair#code=${code.slice(0, 4)}-${code.slice(4)}` : `${url}#pair`
      return { code, expiresAt, url: pairUrl, qrDataUrl: await qr(pairUrl) }
    },
    devices: async (): Promise<MobileDevice[]> => deps.devices.list(),
    revoke: async (id: string): Promise<void> => deps.devices.revoke(String(id)),
    anyVisible: (): boolean => bridge?.anyVisible() ?? false,
    isEnabled: (): boolean => enabled,
    /** Devices whose open app is visible right now (they get the in-app update, not a push). */
    visibleDeviceIds: (): Set<string> => (enabled && bridge ? bridge.visibleDeviceIds() : new Set<string>()),
    /**
     * App quit: close the public door, then stop the bridge. Without `unpublish` the Tailscale publish is left as is (the
     * bridge answers 502 until next start); with it, the port this run published is turned off too (errors swallowed).
     */
    stop: (opts?: { unpublish?: boolean }): Promise<void> => {
      stopRetry()
      quitting = true
      const closed = settleDoor(true)
      return enqueue(async () => {
        await closed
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
