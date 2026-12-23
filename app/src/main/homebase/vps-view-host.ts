import type { ConnectionView } from '../../shared/sharing-guest'
import type { OtherMachine } from '../../shared/machines-inbox'
import { isVpsViewTo, VPS_VIEW, type VpsViewHost, type VpsViewInfo, type VpsViewTo } from '../../shared/vps-view'

interface Frame {
  url: string
}
interface ViewEvent {
  senderFrame: Frame | null
}
/** `webContents.ipc` of the view: only what that one page sends. */
export interface ViewIpc {
  handle(channel: string, cb: (e: ViewEvent) => unknown): void
  on(channel: string, cb: (e: ViewEvent, ...args: unknown[]) => void): unknown
}

export interface VpsViewDeps {
  origin: string
  /** The view's top frame, now. */
  mainFrame(): unknown
  info(): Promise<VpsViewInfo> | VpsViewInfo
  go(to: VpsViewTo): void
  ready(): void
  closeResult(id: unknown, handled: unknown): void
  /** This Mac's own items, for the page's lists. */
  others(): OtherMachine[]
  openThere(key: string): void
}

/** No key is longer. */
const MAX_KEY = 1000

/** The app's side of the VPS's page: it is asked by that page's own top frame only, from the VPS's own address. */
export function serveVpsView(ipc: ViewIpc, d: VpsViewDeps): void {
  const own = (e: ViewEvent): boolean => {
    try {
      return !!e.senderFrame && e.senderFrame === d.mainFrame() && new URL(e.senderFrame.url).origin === d.origin
    } catch {
      return false
    }
  }
  ipc.handle(VPS_VIEW.info, (e) => {
    if (!own(e)) throw new Error('refused')
    return d.info()
  })
  ipc.on(VPS_VIEW.go, (e, to) => void (own(e) && isVpsViewTo(to) && d.go(to)))
  ipc.on(VPS_VIEW.ready, (e) => void (own(e) && d.ready()))
  ipc.handle(VPS_VIEW.others, (e) => {
    if (!own(e)) throw new Error('refused')
    return d.others()
  })
  ipc.on(VPS_VIEW.openThere, (e, key) => void (own(e) && typeof key === 'string' && key.length <= MAX_KEY && d.openThere(key)))
  ipc.on(VPS_VIEW.closeResult, (e, id, handled) => void (own(e) && d.closeResult(id, handled)))
}

let hosts: () => Promise<ConnectionView[]> = async () => []
/** The hosts this Mac joined, once the app has them (main/ipc.ts). */
export const setVpsViewHosts = (read: () => Promise<ConnectionView[]>): void => {
  hosts = read
}
export const vpsViewHosts = async (): Promise<VpsViewHost[]> =>
  (await hosts().catch(() => [])).filter((c) => c.state !== 'joining').map((c) => ({ id: c.id, hostName: c.hostName, state: c.state, bots: c.bots.length }))
