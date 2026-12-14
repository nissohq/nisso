// Phone side of Web Push: subscribe/unsubscribe, badge sync and tap routing.
import { OLD_SW_OPEN } from '../../shared/legacy-names'
import type { Bridge } from './MobileApp'

export type PushClient = Pick<Bridge, 'pushKey' | 'pushSubscribe' | 'pushUnsubscribe' | 'pushTest'>
type Registration = Promise<ServiceWorkerRegistration>

export function pushSupport(w: Window = window): 'ok' | 'not-standalone' | 'unsupported' {
  if (!('serviceWorker' in w.navigator) || !('PushManager' in w) || !('Notification' in w)) return 'unsupported'
  const standalone =
    (w.navigator as Navigator & { standalone?: boolean }).standalone === true ||
    (typeof w.matchMedia === 'function' && w.matchMedia('(display-mode: standalone)').matches)
  return standalone ? 'ok' : 'not-standalone'
}

export function urlBase64ToUint8Array(s: string): Uint8Array {
  const padded = (s + '='.repeat((4 - (s.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/')
  const raw = atob(padded)
  const out = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i)
  return out
}

const toSubscriptionData = (sub: PushSubscription) => sub.toJSON() as Parameters<PushClient['pushSubscribe']>[0]

/** An unknown (absent) key counts as the same: only a known, different key forces a resubscribe. */
function sameKey(have: ArrayBuffer | null | undefined, want: Uint8Array): boolean {
  if (!have) return true
  const a = new Uint8Array(have)
  return a.length === want.length && a.every((b, i) => b === want[i])
}

export async function enablePush(c: PushClient, reg: Registration): Promise<'on' | 'denied'> {
  // iOS only shows the prompt for a call made directly in the tap: nothing may be awaited before it.
  const perm = Notification.requestPermission()
  if ((await perm) !== 'granted') return 'denied'
  const [key, registration] = await Promise.all([c.pushKey(), reg])
  const serverKey = urlBase64ToUint8Array(key)
  let existing = await registration.pushManager.getSubscription()
  // A subscription bound to another VAPID key (the Mac regenerated its keys) would be rejected by the push service.
  if (existing && !sameKey(existing.options?.applicationServerKey, serverKey)) {
    await existing.unsubscribe()
    existing = null
  }
  const sub =
    existing ??
    (await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: serverKey as BufferSource }))
  await c.pushSubscribe(toSubscriptionData(sub))
  return 'on'
}

export async function disablePush(c: PushClient, reg: Registration): Promise<void> {
  await c.pushUnsubscribe()
  const sub = await (await reg).pushManager.getSubscription()
  if (sub) await sub.unsubscribe()
}

/** After a re-pair or a 410 cleanup on the Mac, tell it about the subscription this phone still holds. */
export async function resyncPush(c: PushClient, reg: Registration): Promise<void> {
  try {
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return
    const sub = await (await reg).pushManager.getSubscription()
    if (sub) await c.pushSubscribe(toSubscriptionData(sub))
  } catch {
    /* best effort */
  }
}

export function listenForSwOpen(
  sw: Pick<ServiceWorkerContainer, 'addEventListener' | 'removeEventListener'>,
  setHash: (h: string) => void
): () => void {
  const onMessage = (e: Event): void => {
    const d = (e as MessageEvent).data as { type?: unknown; url?: unknown } | null
    if (d && (d.type === 'nisso:open' || d.type === OLD_SW_OPEN) && typeof d.url === 'string' && d.url.startsWith('/#/')) setHash(d.url.slice(1))
  }
  sw.addEventListener('message', onMessage)
  return () => sw.removeEventListener('message', onMessage)
}

export function syncAppBadge(n: number, nav: Navigator = navigator): void {
  const b = nav as Navigator & { setAppBadge?: (n: number) => Promise<void>; clearAppBadge?: () => Promise<void> }
  try {
    const p = n > 0 ? b.setAppBadge?.(n) : b.clearAppBadge?.()
    void p?.catch(() => {})
  } catch {
    /* badge is best effort */
  }
}
