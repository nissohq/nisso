import type { ClientPair } from '../../core/sync/pair'
import { deviceSession, type SessionSource } from '../../core/auth/session-client'
import { pinnedFetch } from '../../core/auth/pinned-fetch'
import type { Peer } from '../../shared/homebase'

/**
 * Spec https pairing phase 5: the Mac sends its device session on the tailnet too, once it has a key on the VPS. Off:
 * 0.3.0's tailnet installs have no key and stay as they are; the cutover release turns this on together with
 * registering the key (`pairMac`) and the VPS's `SERVER_ENV.LEGACY_TOKENS=off`.
 */
export const SYNC_TAILNET_SESSIONS: boolean = false

/** One session per VPS origin and device for every Mac-side caller (§8.3): hub client, pairing codes, device list. */
const sessions = new Map<string, SessionSource>()
/** After a re-pair, or for tests: the next caller starts a new session. */
export const forgetVpsSessions = (): void => sessions.clear()

/** A connection or certificate failure (never our own timeout or an answer): the request did not reach Nisso. */
const CONNECT_FAILED = /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|CERT|ALTNAME|UNABLE_TO|SELF_SIGNED|ERR_TLS|ERR_SSL/i
const causeText = (e: unknown): string => {
  const c = (e as { cause?: { code?: unknown } } | null)?.cause
  return String(c?.code ?? '')
}

/** §7.6: the public address fails (an expired certificate) and the VPS is also on the tailnet: the same call there. */
export function withTailnetFallback(origin: string, tailnetName: string, base: typeof fetch): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    try {
      return await base(input, init)
    } catch (e) {
      const url = String(input)
      if (!url.startsWith(`${origin}/`) || !CONNECT_FAILED.test(causeText(e)) || init?.signal?.aborted) throw e
      return base(`https://${tailnetName}${url.slice(origin.length)}`, init)
    }
  }) as typeof fetch
}

/**
 * How the Mac reaches the VPS (spec https pairing §8.3): over https with this Mac's device session (and the pinned
 * certificate in self-signed mode); on the tailnet with the sync token only, until phase 5.
 */
export function vpsNet(pair: ClientPair, vps: Pick<Peer, 'transport' | 'tailnetName'> | null, base?: typeof fetch, tailnetSessions = SYNC_TAILNET_SESSIONS): { origin: string; fetch: typeof fetch; auth: SessionSource | null } {
  const origin = new URL(pair.hubUrl).origin
  const https = vps?.transport === 'https'
  const plain: typeof fetch = base ?? ((...a) => fetch(...a))
  const direct = pair.pin ? pinnedFetch(origin, pair.pin) : plain
  const f = https && !pair.pin && vps?.tailnetName ? withTailnetFallback(origin, vps.tailnetName, direct) : direct
  const withKey = !!pair.deviceId && !!pair.deviceKey && (https || tailnetSessions)
  if (!withKey) return { origin, fetch: f, auth: null }
  const key = `${origin}|${pair.deviceId}`
  let auth = base ? undefined : sessions.get(key)
  if (!auth) {
    auth = deviceSession({ origin, deviceId: pair.deviceId!, privateKey: pair.deviceKey!, fetch: f })
    if (!base) sessions.set(key, auth)
  }
  return { origin, fetch: f, auth }
}
