import { tMain } from '../../main/i18n'
import { VAPID_SUBJECT, type SendPush } from '../../main/mobile/push'
import type { PushSubscriptionData } from '../../shared/mobile'

/**
 * "The home has moved": sent once by the new home, right after a move, to every paired phone (the devices and the
 * VAPID keys moved with the brain). Returns how many phones got it.
 */
export async function pushMovedNotice(o: {
  devices: { pushTargets(): { id: string; push: PushSubscriptionData }[] }
  vapid: { publicKey: string; privateKey: string }
  send: SendPush
}): Promise<number> {
  const payload = JSON.stringify({ title: tMain('homebase.moved.push'), body: '', url: '/#/', badge: 0, tag: 'homebase-moved' })
  const opts = { TTL: 86400, urgency: 'high' as const, timeout: 10000, vapidDetails: { subject: VAPID_SUBJECT, publicKey: o.vapid.publicKey, privateKey: o.vapid.privateKey } }
  const results = await Promise.all(
    o.devices.pushTargets().map((t) =>
      o.send(t.push, payload, opts).then(
        () => true,
        () => {
          console.error(`[push] moved notice failed for device ${t.id}`)
          return false
        }
      )
    )
  )
  return results.filter(Boolean).length
}
