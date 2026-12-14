// Types shared between main and renderer for the phone bridge (no Node imports).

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
