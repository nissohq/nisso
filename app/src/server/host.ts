import { join } from 'node:path'
import type { Host } from '../core/host'
import { fileSecretBox } from '../core/secret-box'
import type { PlannedNotification } from '../main/notify-policy'

export type ServerNotifySink = (plans: PlannedNotification[]) => void

/**
 * The headless server's `Host`: secrets in `<data>/secret.key` (0600), no window, and every notification goes to the
 * phone push (the sink is set once the pusher exists; until then a notification is dropped).
 */
export function serverHost(dataDir: string): Host & { setNotifySink(sink: ServerNotifySink | null): void } {
  let sink: ServerNotifySink | null = null
  return {
    kind: 'server',
    notify: ({ title, body, itemId }) => sink?.([{ title, body, key: itemId ?? null }]),
    secretBox: fileSecretBox(join(dataDir, 'secret.key')),
    paths: { data: dataDir },
    setNotifySink: (s) => {
      sink = s
    }
  }
}
