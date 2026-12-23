import type { AppPrefsPatch } from '../../shared/admin'
import { createBridgeClient } from '../../shared/bridge/client'
import { readPairLink } from '../../shared/bridge/device-auth'
import { decodeError } from '../../shared/i18n/errors'
import type { NissoApi } from '../../shared/ipc'
import type { VpsViewApi, VpsViewInfo } from '../../shared/vps-view'
import { sourceOf } from '../mobile/file-source'
import { idbKeyStore } from '../mobile/key-store'
import { authFor, NEEDS_PAIRING_URL } from '../mobile/sign-in'

const AGAIN_MS = 3_000

type OnLink = (cb: (s: 'up' | 'down') => void) => () => void

/**
 * The server's answers, with what the app around the page does for it. After a lost connection the server no longer knows
 * which chats are open here, and what they said meanwhile is missing: the page hears what it hears when the engine was
 * away ('off', then the status), and opens them again.
 */
export function withHost(api: NissoApi, host: VpsViewApi, onLink: OnLink): NissoApi {
  const own: Partial<NissoApi> = {
    onChatStatus: (cb) => {
      let ended = false
      let wasUp = false
      let lost = false
      const offStatus = api.onChatStatus(cb)
      const offLink = onLink((s) => {
        if (s === 'down') {
          lost = wasUp
          return
        }
        wasUp = true
        if (!lost) return
        lost = false
        void api.chatStatus().then(
          (now) => {
            if (ended) return
            cb('off')
            cb(now)
          },
          () => undefined
        )
      })
      return () => {
        ended = true
        offStatus()
        offLink()
      }
    },
    onPaneCloseRequest: (cb) => host.onClose((id) => host.closeResult(id, cb())),
    onOpenItem: (cb) => host.onOpenItem?.(cb) ?? (() => {}),
    othersInbox: async () => (await host.others?.()) ?? [],
    onOthersInbox: (cb) => host.onOthers?.(cb) ?? (() => {})
  }
  return new Proxy(api, { get: (t, p) => (Object.prototype.hasOwnProperty.call(own, p) ? own[p as keyof NissoApi] : t[p as keyof NissoApi]) })
}

/** One app, one language and one owner: the server takes over the Mac's, so what it writes itself is in it too. */
export async function takeOverPrefs(api: Pick<NissoApi, 'getAppPrefs' | 'setAppPrefs' | 'userName'>, info: Pick<VpsViewInfo, 'language' | 'ownerName'>): Promise<void> {
  const [p, name] = await Promise.all([api.getAppPrefs(), api.userName()])
  const patch: AppPrefsPatch = {
    ...(p.language !== info.language ? { language: info.language } : {}),
    ...(info.ownerName && !name ? { ownerName: info.ownerName } : {})
  }
  if (Object.keys(patch).length) await api.setAppPrefs(patch)
}

/** Signs this page in and sets `window.nisso`. Null: the Mac was asked to pair it, and loads it again with a code. */
export async function startDesk(): Promise<VpsViewInfo | null> {
  const host = window.nissoHost
  if (!host) throw new Error('This page opens in the Nisso app only')
  const info = await host.info()
  const base = location.origin
  const auth = authFor(base, null, idbKeyStore)
  await auth?.load()
  const link = readPairLink(location)
  // The code leaves the address bar at once.
  if (location.search || link) history.replaceState(null, '', location.pathname)
  let asked = false
  const askMac = (): void => {
    asked = true
    location.href = NEEDS_PAIRING_URL
    // The Mac may not reach the VPS just now, or may have been asked a moment ago.
    setTimeout(askMac, 16_000)
  }
  const client = createBridgeClient({
    base,
    storage: null,
    client: {
      openExternal: async (url) => void window.open(url, '_blank', 'noopener'),
      copyText: (text) => navigator.clipboard.writeText(text),
      readFile: sourceOf
    },
    auth,
    desk: true,
    onUnauthorized: () => void (asked || askMac())
  })
  if (link) await client.pair(link.code, link.name || 'Mac', 'view').catch((e) => console.error('Pairing this view failed:', e))
  if (!client.paired()) {
    if (!asked) askMac()
    return null
  }
  // A view paired before it had this page has a phone's rights only: it is paired again.
  for (;;) {
    try {
      await client.api.userName()
      break
    } catch (e) {
      if (asked) return null
      if (decodeError(e)?.code === 'mobile.macOnly') {
        await client.unpair?.().catch(() => undefined)
        if (!asked) askMac()
        return null
      }
      await new Promise((r) => setTimeout(r, AGAIN_MS))
    }
  }
  const visible = (): boolean => document.visibilityState === 'visible'
  document.addEventListener('visibilitychange', () => client.setVisible(visible()))
  client.setVisible(visible())
  await takeOverPrefs(client.api, info).catch((e) => console.error('The server keeps its language:', e))
  window.nisso = withHost(client.api, host, client.onLink)
  return info
}
