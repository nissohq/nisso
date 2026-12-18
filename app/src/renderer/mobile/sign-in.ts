import { hasToken, type TokenStore } from '../../shared/bridge/client'
import { createDeviceAuth, type DeviceAuth } from '../../shared/bridge/device-auth'
import { FUNNEL_PORTS } from '../../shared/mobile'
import { webSigner, type WebKeyStore } from './web-signer'

/** The page asks the Mac to pair its view again (the view's navigation guard catches it, §8.5). */
export const NEEDS_PAIRING_URL = 'nisso:needs-pairing'

/**
 * Keys on any https address but the Mac's on the tailnet (and the development bridge on loopback). Under a Tailscale name
 * the port tells: the Mac's public address has one of Funnel's, its tailnet one never. A VPS is on the tailnet at 443, where
 * it takes keys and tokens: a phone that it gave a token before (`hasToken`) goes on with that.
 */
export function usesDeviceKeys(base: string, hasToken = false): boolean {
  try {
    const u = new URL(base)
    if (u.protocol !== 'https:' || u.hostname === 'localhost' || u.hostname === '127.0.0.1') return false
    return !u.hostname.endsWith('.ts.net') || (!hasToken && FUNNEL_PORTS.some((p) => p === Number(u.port || 443)))
  } catch {
    return false
  }
}

/** How this page signs in (spec https pairing §8.4): with a key of its own, or, where this is null, with a token. */
export const authFor = (base: string, storage: TokenStore | null, store: () => WebKeyStore): DeviceAuth | null =>
  usesDeviceKeys(base, hasToken(storage)) ? createDeviceAuth({ base, store: store(), signerFor: webSigner() }) : null
