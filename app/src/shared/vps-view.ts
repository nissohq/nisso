import type { Lang } from './i18n/lang'
import type { OtherMachine } from './machines-inbox'

/** Between the VPS's page in the Mac app (renderer/desk) and the app around it (preload/vps-view.ts). */
export const VPS_VIEW = {
  info: 'nisso:vpsView:info',
  go: 'nisso:vpsView:go',
  ready: 'nisso:vpsView:ready',
  close: 'nisso:vpsView:close',
  closeResult: 'nisso:vpsView:closeResult',
  open: 'nisso:vpsView:open',
  others: 'nisso:vpsView:others',
  othersChanged: 'nisso:vpsView:othersChanged',
  openThere: 'nisso:vpsView:openThere'
} as const

/** Where the page may send the app: this Mac, the VPS's connection and setup, adding a machine, a host that was joined. */
export type VpsViewTo = 'mac' | 'setup' | 'add' | `guest:${string}`
export const isVpsViewTo = (v: unknown): v is VpsViewTo => v === 'mac' || v === 'setup' || v === 'add' || (typeof v === 'string' && /^guest:[0-9a-f]{16}$/.test(v))

/** A joined host as the machine switcher shows it: nothing of its bots but their number. */
export interface VpsViewHost {
  id: string
  hostName: string | null
  state: string
  bots: number
}

export interface VpsViewInfo {
  language: Lang
  ownerName: string
  vps: { id: string; name: string }
  separate: boolean
  hosts: VpsViewHost[]
}

/** `window.nissoHost` of the VPS's page. */
export interface VpsViewApi {
  info(): Promise<VpsViewInfo>
  go(to: VpsViewTo): void
  /** Something is drawn: until then the app shows its own sidebar there. */
  ready(): void
  /** Cmd+W, as the Mac's own window gets it. */
  onClose(cb: (id: number) => void): () => void
  closeResult(id: number, handled: boolean): void
  /** An item of this VPS was picked in the app. Like what follows, missing in an app from before it. */
  onOpenItem?(cb: (key: string) => void): () => void
  /** What waits for the owner on the Mac. */
  others?(): Promise<OtherMachine[]>
  onOthers?(cb: (m: OtherMachine[]) => void): () => void
  /** Back to the Mac, at this item of it. */
  openThere?(key: string): void
}
