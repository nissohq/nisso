import { tMain } from '../../main/i18n'
import type { ExpoSender } from '../../main/mobile/expo-push'
import { generalSentence, VAPID_SUBJECT, type SendPush } from '../../main/mobile/push'
import { isExpoPush, type PushTarget } from '../../shared/mobile'

/**
 * "The home has moved": sent once by the new home, right after a move, to every paired phone (the devices and the
 * VAPID keys moved with the brain). Returns how many phones got it.
 */
export async function pushMovedNotice(o: {
  devices: { pushTargets(): { id: string; push: PushTarget }[] }
  vapid: { publicKey: string; privateKey: string }
  send: SendPush
  expo: Pick<ExpoSender, 'send'>
}): Promise<number> {
  const notice = { title: tMain('homebase.moved.push'), body: '', url: '/#/', badge: 0, tag: 'homebase-moved' }
  const payload = JSON.stringify(notice)
  const opts = { TTL: 86400, urgency: 'high' as const, timeout: 10000, vapidDetails: { subject: VAPID_SUBJECT, publicKey: o.vapid.publicKey, privateKey: o.vapid.privateKey } }
  const results = await Promise.all(
    o.devices.pushTargets().map((t) =>
      (isExpoPush(t.push) ? o.expo.send(t.push, notice, generalSentence()).then((r) => r === 'ok') : o.send(t.push, payload, opts).then(() => true))
        .catch(() => false)
        .then((ok) => {
          if (!ok) console.error(`[push] moved notice failed for device ${t.id}`)
          return ok
        })
    )
  )
  return results.filter(Boolean).length
}
