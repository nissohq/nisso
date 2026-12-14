import webpush from 'web-push'
import { tMain } from '../i18n'
import type { StateFile } from '../state-file'
import type { InboxItem } from '../../shared/inbox'
import type { PushSubscriptionData } from '../../shared/mobile'
import { badgeCount, type PlannedNotification } from '../notify-policy'
import { LocalizedError } from '../../shared/i18n/errors'
import { IDENTITY } from '../../shared/identity'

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

export interface PushPayload { title: string; body: string; url: string; badge: number; tag: string }

const cut = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s)

export function payloadFor(plan: PlannedNotification, items: InboxItem[], badge: number): PushPayload {
  let url = '/#/inbox'
  if (plan.key !== null) {
    const item = items.find((i) => i.key === plan.key)
    url = item?.kind === 'chat-approval' && item.sessionId
      ? `/#/chat/${encodeURIComponent(item.who)}/${encodeURIComponent(item.sessionId)}`
      : `/#/inbox/${encodeURIComponent(plan.key)}`
  }
  return { title: cut(plan.title, 80), body: cut(plan.body, 200), url, badge, tag: plan.key ?? 'summary' }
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
    pushTargets(): { id: string; push: PushSubscriptionData }[]
    setPush(id: string, sub: PushSubscriptionData | null): boolean
  }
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

export function createPusher(d: PusherDeps): { notify(plans: PlannedNotification[]): void; test(deviceId: string): Promise<void>; publicKey(): string } {
  const opts = (): Parameters<SendPush>[2] => ({
    TTL: 86400,
    urgency: 'high',
    timeout: 10000,
    vapidDetails: { subject: VAPID_SUBJECT, publicKey: d.vapid.publicKey, privateKey: d.vapid.privateKey }
  })

  /** Sends one payload; true when delivered. 404/410 drop the subscription; other errors keep it (device id and status only in the log). */
  const deliver = async (id: string, sub: PushSubscriptionData, payload: PushPayload): Promise<boolean> => {
    try {
      await d.send(sub, JSON.stringify(payload), opts())
      return true
    } catch (err) {
      const status = statusOf(err)
      if (status === 404 || status === 410) {
        // Only drop the subscription this send used: the phone may have re-subscribed while the request was in flight.
        try {
          const now = d.devices.pushTargets().find((t) => t.id === id)
          if (now && now.push.endpoint === sub.endpoint) d.devices.setPush(id, null)
        } catch { /* ignore */ }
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
        // At the Mac too: a guest's bot waits for the owner.
        const due = d.isAway() ? plans : plans.filter((p) => items.some((i) => i.key === p.key && i.kind === 'chat-approval' && i.guest))
        if (due.length === 0) return
        const visible = d.visibleDeviceIds()
        const targets = d.devices.pushTargets().filter((t) => !visible.has(t.id))
        if (targets.length === 0) return
        const badge = badgeCount(items)
        for (const plan of due) {
          const payload = payloadFor(plan, items, badge)
          for (const t of targets) void deliver(t.id, t.push, payload)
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
    publicKey: () => d.vapid.publicKey
  }
}
