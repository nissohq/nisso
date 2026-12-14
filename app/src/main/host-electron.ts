import { app, Notification, safeStorage, shell } from 'electron'
import type { Host } from '../core/host'

/** The Mac's `Host`: system notifications, `safeStorage` (Keychain), userData and the default browser. */
export function electronHost(): Host {
  return {
    kind: 'mac',
    notify: ({ title, body }) => new Notification({ title, body }).show(),
    secretBox: {
      seal: (plain) => safeStorage.encryptString(plain),
      open: (sealed) => safeStorage.decryptString(sealed)
    },
    paths: { data: app.getPath('userData') },
    openExternal: (url) => void shell.openExternal(url).catch(() => undefined)
  }
}
