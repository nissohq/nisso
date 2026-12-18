// Types shared between main and renderer for the phone bridge (no Node imports).
import type { DoorView } from './sharing-host'

/** A file that is attached comes in pieces of at most this (`/api/upload`). */
export const UPLOAD_PIECE = 4 * 1024 * 1024
/** One file. */
export const MAX_UPLOAD = 2 * 1024 ** 3
/** What has to stay free on the disk of the machine that takes it; less for a file that could also come as bytes. */
export const MIN_FREE = 5 * 1024 ** 3
export const MIN_FREE_SMALL = 200 * 1024 ** 2
/** Files that are there: of one device that wait to be sent, and all of them, the sent ones and the machine's own included. */
export const MAX_STAGED_DEVICE = 4 * 1024 ** 3
export const MAX_STAGED = 8 * 1024 ** 3
/** Uploads of one device that are not complete. */
export const MAX_OPEN_UPLOADS = 3

/** The only ports on which Tailscale Funnel puts something on the internet. What the Mac has on its tailnet is on another (`AppPorts.tailscaleHttps`). */
export const FUNNEL_PORTS = [443, 8443, 10000] as const

export interface MobileTailscaleState {
  installed: boolean
  running: boolean
  loginName: string | null
  dnsName: string | null
}

export interface MobileStatus {
  enabled: boolean
  url: string | null
  tailscale: MobileTailscaleState
  error: string | null
  /** The switch for phones without Tailscale. It counts only while `enabled`. */
  publicOn: boolean
  /** The public address behind that switch; absent: it is not offered here (this Mac is a guest of another home, or has no such door). */
  door?: DoorView
  /** The public address is being taken back. Nobody is let in by it any more. */
  doorClosing?: true
  /** The app turned that switch off when it started, as it could not be sure that it was turned on on this Mac. Until it is pressed. */
  publicWentOff?: true
  /** That switch is on, but the app could not find out yet whether it was turned on on this Mac: closed, and it tries again. */
  publicUnchecked?: true
  /** The phones that came in by the public address know another one, and have to be paired again. Until one is, or `mobileAddressSeen`. */
  addressChanged?: true
  /** The public address has been live for a few minutes only: a phone may not find it yet. */
  addressFresh?: true
  /**
   * A public address that should not be there but still is, or may be. `text`: an error code for the owner. `recordBroken`: the
   * app's note of it is damaged, so it does not know whether there is one; the switch and `mobileDoorRetry` look, and mend it.
   */
  doorLeft?: { code: 'unpublish' | 'otherAccount' | 'recordBroken'; text: string }
}

export interface MobilePairing {
  code: string
  expiresAt: number
  url: string
  qrDataUrl: string
}

export interface MobileDevice {
  id: string
  name: string
  createdAt: number
  lastSeenAt: number
  pushEnabled: boolean
  /** Spec https pairing §6.1 (absent from a 0.3.0 Mac's own list). */
  kind?: 'mac' | 'phone' | 'view'
  /** The public IP it was last seen from (the VPS's public listener only). */
  lastSeenIp?: string
  /** A 0.3.0 phone with a long-lived token (no key): works on the tailnet only. */
  legacy?: boolean
}

export interface PushSubscriptionData {
  endpoint: string
  keys: { p256dh: string; auth: string }
}

/** A registration of the iPhone app with Expo's push service. `key`: base64url of 32 bytes, made by the phone, seals the text. */
export interface ExpoPushData {
  kind: 'expo'
  token: string
  key: string
}

/** Where a device gets its notifications. A web subscription has no `kind`, as it was stored before there was another. */
export type PushTarget = PushSubscriptionData | ExpoPushData

export const isExpoPush = (t: PushTarget): t is ExpoPushData => 'kind' in t && t.kind === 'expo'

/** What belongs to one device only. */
export const pushAddress = (t: PushTarget): string => (isExpoPush(t) ? t.token : t.endpoint)

/** When a phone is told about something that needs the owner: while nobody is at the Mac, in any case, or not at all. */
export type PushWhen = 'away' | 'always' | 'never'

export const PUSH_WHEN: readonly PushWhen[] = ['away', 'always', 'never']

export const isPushWhen = (v: unknown): v is PushWhen => PUSH_WHEN.includes(v as PushWhen)

/** `/api/push/when`: what holds for the device that asks, and what this machine offers (a VPS has no desk to be away from). */
export interface PushWhenState {
  when: PushWhen
  choices: PushWhen[]
}
