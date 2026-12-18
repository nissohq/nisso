import webpush from 'web-push'
import { tMain } from '../i18n'
import type { StateFile } from '../state-file'
import type { InboxItem } from '../../shared/inbox'
import { isExpoPush, type PushSubscriptionData, type PushTarget, type PushWhen, type PushWhenState } from '../../shared/mobile'
import { badgeCount, type PlannedNotification } from '../notify-policy'
import { LocalizedError } from '../../shared/i18n/errors'
import { IDENTITY } from '../../shared/identity'
import { cutWhole } from '../../shared/text'
import { itemUrl } from '../../shared/widget'
import { validateExpoPush, type ExpoSender } from './expo-push'

export interface VapidKeys { publicKey: string; privateKey: string }

export const VAPID_SUBJECT = IDENTITY.vapidSubject

const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.length > 0

const B64URL_ONLY = /^[A-Za-z0-9_-]+$/
/** True for a base64url string that decodes to exactly `bytes` bytes. */
const keyOfLength = (v: unknown, bytes: number): v is string =>
  nonEmpty(v) && B64URL_ONLY.test(v) && Buffer.from(v, 'base64url').length === bytes

/**
 * Keys are generated once and kept; a corrupt, partial or wrongly sized file is regenerated.
 * The file is private (0600). When it cannot be written the keys would not survive a restart, so null: push stays off.
 */
export function loadOrCreateVapid(file: StateFile, generate: () => VapidKeys = () => webpush.generateVAPIDKeys()): VapidKeys | null {
  const raw = file.read<unknown>(null) as Partial<VapidKeys> | null
  if (raw && typeof raw === 'object' && keyOfLength(raw.publicKey, 65) && keyOfLength(raw.privateKey, 32)) {
    return { publicKey: raw.publicKey, privateKey: raw.privateKey }
  }
  const g = generate()
  const keys = { publicKey: g.publicKey, privateKey: g.privateKey }
  try {
    file.write(keys, 0o600)
  } catch (err) {
    console.error('[push] could not store the VAPID keys, push stays off:', err instanceof Error ? err.message : 'error')
    return null
  }
  return keys
}

const PUSH_HOSTS: ReadonlySet<string> = new Set([
  'web.push.apple.com',
  'fcm.googleapis.com',
  'updates.push.services.mozilla.com'
])
const BASE64URL = /^[A-Za-z0-9_-]+=*$/

const validKey = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 200 && BASE64URL.test(v)

/** A paired device must not make the Mac POST to an arbitrary host: https + allowlisted push service only. */
export function validateSubscription(v: unknown): PushSubscriptionData | null {
  if (!v || typeof v !== 'object') return null
  const o = v as { endpoint?: unknown; keys?: unknown }
  if (typeof o.endpoint !== 'string' || o.endpoint.length === 0 || o.endpoint.length > 1024) return null
  let url: URL
  try { url = new URL(o.endpoint) } catch { return null }
  if (url.protocol !== 'https:' || !PUSH_HOSTS.has(url.hostname)) return null
  if (!o.keys || typeof o.keys !== 'object') return null
  const k = o.keys as { p256dh?: unknown; auth?: unknown }
  if (!validKey(k.p256dh) || !validKey(k.auth)) return null
  return { endpoint: o.endpoint, keys: { p256dh: k.p256dh, auth: k.auth } }
}

/** What a paired device may register: the iPhone app's token with its key, or a web subscription. */
export function validatePushTarget(v: unknown): PushTarget | null {
  return (v as { kind?: unknown } | null)?.kind === 'expo' ? validateExpoPush(v) : validateSubscription(v)
}

export interface PushPayload { title: string; body: string; url: string; badge: number; tag: string }

/** The only words of a notification for the iPhone app that are readable on the way, and what it shows when it cannot open the rest. */
export const generalSentence = (): { title: string; body: string } => ({ title: tMain('notify.general.title'), body: tMain('notify.general.body') })

export function payloadFor(plan: PlannedNotification, items: InboxItem[], badge: number): PushPayload {
  const { key } = plan
  const url = key === null ? '/#/inbox' : itemUrl(items.find((i) => i.key === key) ?? { key })
  return { title: cutWhole(plan.title, 80), body: cutWhole(plan.body, 200), url, badge, tag: plan.key ?? 'summary' }
}

export interface PowerMonitorLike {
  getSystemIdleState(thresholdS: number): string
  on(e: 'lock-screen' | 'unlock-screen', fn: () => void): unknown
  off(e: 'lock-screen' | 'unlock-screen', fn: () => void): unknown
}

/** The Mac counts as away when the screen is locked or the user has been idle for `idleS` seconds. */
export function createAwayDetector(pm: PowerMonitorLike, idleS = 300): { isAway(): boolean; dispose(): void } {
  let locked = false
  const onLock = (): void => { locked = true }
  const onUnlock = (): void => { locked = false }
  pm.on('lock-screen', onLock)
  pm.on('unlock-screen', onUnlock)
  return {
    isAway: () => {
      if (locked) return true
      const s = pm.getSystemIdleState(idleS)
      return s === 'idle' || s === 'locked'
    },
    dispose: () => {
      pm.off('lock-screen', onLock)
      pm.off('unlock-screen', onUnlock)
    }
  }
}

export type SendPush = (
  sub: PushSubscriptionData,
  payload: string,
  opts: { TTL: number; urgency: 'high'; timeout: number; vapidDetails: { subject: string; publicKey: string; privateKey: string } }
) => Promise<unknown>

export interface PusherDeps {
  devices: {
    /** `push` is the same object until the device registers again. */
    pushTargets(): { id: string; push: PushTarget }[]
    setPush(id: string, t: PushTarget | null): boolean
    pushWhen(id: string): PushWhen
    on(e: 'changed', fn: () => void): unknown
    off(e: 'changed', fn: () => void): unknown
  }
  /** What a phone may choose from here: without a desk there is no 'away', and a stored one is 'always'. */
  choices: readonly PushWhen[]
  expo: ExpoSender
  vapid: VapidKeys
  send: SendPush
  items(): InboxItem[]
  isEnabled(): boolean
  isAway(): boolean
  visibleDeviceIds(): Set<string>
}

const statusOf = (err: unknown): number | undefined => {
  const c = (err as { statusCode?: unknown } | null)?.statusCode
  return typeof c === 'number' ? c : undefined
}

const MAX_TOLD = 1000

export function createPusher(d: PusherDeps): { notify(plans: PlannedNotification[]): void; test(deviceId: string): Promise<void>; when(deviceId: string): PushWhenState; publicKey(): string; dispose(): void } {
  const opts = (): Parameters<SendPush>[2] => ({
    TTL: 86400,
    urgency: 'high',
    timeout: 10000,
    vapidDetails: { subject: VAPID_SUBJECT, publicKey: d.vapid.publicKey, privateKey: d.vapid.privateKey }
  })

  /**
   * Whether the device still has the very registration that was sent to. The phone may have registered again meanwhile,
   * also with the same token and key: what was said about the earlier one is then out of date.
   */
  const isCurrent = (id: string, sent: PushTarget): boolean => {
    try {
      return d.devices.pushTargets().some((t) => t.id === id && t.push === sent)
    } catch {
      return false
    }
  }
  const drop = (id: string, sent: PushTarget): void => {
    try {
      if (isCurrent(id, sent)) d.devices.setPush(id, null)
    } catch { /* ignore */ }
  }

  /** Revoked, turned off or registered anew: nobody waits for the receipt any more. */
  const onDevices = (): void => d.expo.prune()
  d.devices.on('changed', onDevices)

  /** `device key` of the requests that a phone was told of: the engine lists one again when a conversation is taken up anew. */
  const told = new Set<string>()
  const tellOnce = async (id: string, sub: PushTarget, payload: PushPayload, key: string): Promise<void> => {
    const mark = `${id} ${key}`
    if (told.has(mark)) return
    if (told.size >= MAX_TOLD) told.delete(told.values().next().value!)
    told.add(mark)
    if (!(await deliver(id, sub, payload))) told.delete(mark)
  }

  const when = (id: string): PushWhen => {
    const w = d.devices.pushWhen(id)
    return d.choices.includes(w) ? w : 'always'
  }

  /** Sends one payload; true when delivered. A dead registration (404/410, DeviceNotRegistered) is dropped; other errors keep it (device id and status only in the log; for the iPhone app the sender has logged why). */
  const deliver = async (id: string, sub: PushTarget, payload: PushPayload): Promise<boolean> => {
    if (isExpoPush(sub)) {
      const r = await d.expo.send(sub, payload, generalSentence(), { current: () => isCurrent(id, sub), gone: () => drop(id, sub) })
      if (r === 'gone') drop(id, sub)
      return r === 'ok'
    }
    try {
      await d.send(sub, JSON.stringify(payload), opts())
      return true
    } catch (err) {
      const status = statusOf(err)
      if (status === 404 || status === 410) {
        drop(id, sub)
      } else {
        console.error(`[push] send failed for device ${id}${status ? ` (status ${status})` : ''}`)
      }
      return false
    }
  }

  return {
    notify(plans) {
      try {
        if (plans.length === 0 || !d.isEnabled()) return
        const items = d.items()
        const visible = d.visibleDeviceIds()
        const targets = d.devices
          .pushTargets()
          .map((t) => ({ ...t, when: when(t.id) }))
          .filter((t) => !visible.has(t.id) && t.when !== 'never')
        if (targets.length === 0) return
        const away = d.isAway()
        const badge = badgeCount(items)
        for (const plan of plans) {
          // At the Mac too: a guest's bot waits for the owner. What is seen already goes to 'always' alone.
          const all = (away && plan.request !== 'seen') || items.some((i) => i.key === plan.key && i.kind === 'chat-approval' && i.guest)
          const payload = payloadFor(plan, items, badge)
          for (const t of targets) {
            if (!all && t.when !== 'always') continue
            void (plan.request && plan.key !== null ? tellOnce(t.id, t.push, payload, plan.key) : deliver(t.id, t.push, payload))
          }
        }
      } catch (err) {
        console.error('[push] notify failed', err instanceof Error ? err.name : 'error')
      }
    },
    async test(deviceId) {
      const target = d.devices.pushTargets().find((t) => t.id === deviceId)
      if (!target) throw new LocalizedError('mobile.noSubscription')
      const payload: PushPayload = {
        title: tMain('notify.test.title'),
        body: tMain('notify.test.body'),
        url: '/#/inbox',
        badge: badgeCount(d.items()),
        tag: 'test'
      }
      if (!(await deliver(deviceId, target.push, payload))) throw new LocalizedError('mobile.testPushFailed')
    },
    when: (deviceId) => ({ when: when(deviceId), choices: [...d.choices] }),
    publicKey: () => d.vapid.publicKey,
    dispose() {
      d.devices.off('changed', onDevices)
      d.expo.stop()
    }
  }
}
