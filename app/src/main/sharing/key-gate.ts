import type http from 'node:http'
import { isIP } from 'node:net'
import { keyIdOf, newMacDeviceKey, publicKeyOf } from '../../core/auth/keys'
import { ipKey, RateLimiter } from '../../core/auth/rate-limit'
import { SESSION_TTL_MS, SessionStore, type Proof } from '../../core/auth/sessions'
import { GUEST_STATUS, KEY_HEADER, PING_HEADER, type GateFailure, type SessionAnswer } from '../../shared/sharing-protocol'
import type { Gate, GateAnswer } from './guest-server'
import type { GuestBook } from './guests'
import type { SharingLog } from './log'

// The gate of the public door. Nobody says who comes from the internet, so a guest proves it: by signing something new,
// each time, with the key they joined with. For that they get a session of 15 minutes.
//
// What an unproven one hears is the same whether the key is known or not. And as a key's id is told to nobody else, one
// that names a known key is never turned away for what others do from the same address.

/** Of the requests at the same time, how many may be strangers'; the rest is kept for guests. */
const QUOTA = { outside: 96, joins: 24 }
const KEY_ID = /^[0-9a-f]{16}$/
const PING = /^[0-9a-f]{32}$/
const KEYED = 'key:'

export interface KeyGateOptions {
  book: Pick<GuestBook, 'keyed' | 'verifyKey' | 'joinWithKey' | 'cameIn' | 'onChange'>
  log: Pick<SharingLog, 'add'>
  /** The public address, as the invites give it; null while there is none. */
  origin: () => string | null
  now?: () => number
}

export interface KeyGate extends Gate {
  /** Ends every session. */
  dropAll(): void
  close(): void
}

/** Who asks, by the address Tailscale puts there (it drops what the client sent: spec §3). What has none, or is odd, counts as one. */
export function sourceOf(req: Pick<http.IncomingMessage, 'headers'>): string {
  const ip = req.headers['x-forwarded-for']
  return typeof ip === 'string' && isIP(ip) ? ipKey(ip) : 'unknown'
}

const failure = (error: GateFailure['error']): GateAnswer => ({
  status: error === 'suspended' || error === 'expired' ? GUEST_STATUS.stopped : GUEST_STATUS.refused,
  body: { ok: false, error } satisfies GateFailure
})
const done = (body: unknown): GateAnswer => ({ status: GUEST_STATUS.ok, body })

export function createKeyGate(o: KeyGateOptions): KeyGate {
  const limiter = new RateLimiter(o.now)
  // What an unknown key's signature is checked with, so that it takes as long.
  const nobody = newMacDeviceKey()
  const keyInfo = (publicKey: string) => ({ alg: 'ed25519' as const, publicKey })
  const sessions = new SessionStore({
    lookup: (key) => {
      const known = o.book.keyed(key)
      return known?.state === 'active' ? { ...keyInfo(known.publicKey), scopes: [] } : null
    },
    origins: () => [o.origin()].filter((x) => x !== null),
    now: o.now
  })
  // Also when that cannot be told: they are asked about again at every use.
  const stop = o.book.onChange(() => sessions.review())

  /** Null: proven. */
  function prove(proof: Proof, publicKey: string): GateAnswer | null {
    if (sessions.prove(proof, () => keyInfo(publicKey))) return null
    return failure(sessions.lastRefusal === 'nonce' ? 'session' : 'stranger')
  }

  function join(b: Record<string, unknown>, source: string): GateAnswer {
    const { code, device, publicKey, nonce, origin, sig } = b
    if (typeof code !== 'string' || typeof device !== 'string' || typeof publicKey !== 'string' || !publicKeyOf('ed25519', publicKey)) return 'refused'
    const key = keyIdOf(publicKey)
    if (o.book.keyed(key) === null && limiter.over('pair', source)) return 'cut'
    const unproven = prove({ deviceId: key, nonce, origin, sig }, publicKey)
    if (unproven) {
      limiter.fail('session', source)
      return unproven
    }
    const joined = o.book.joinWithKey(publicKey, code, device)
    if (joined) return done(joined)
    limiter.fail('pair', source)
    return 'refused'
  }

  function signIn(b: Record<string, unknown>, source: string): GateAnswer {
    const key = typeof b.key === 'string' && KEY_ID.test(b.key) ? b.key : ''
    const known = key ? o.book.keyed(key) : null
    const [rule, counted] = known ? (['device', `${key}|${source}`] as const) : (['session', source] as const)
    if (limiter.over(rule, counted)) return 'cut'
    const unproven = prove({ deviceId: key, nonce: b.nonce, origin: b.origin, sig: b.sig }, known?.publicKey ?? nobody.publicKey)
    if (unproven || !known) {
      // A nonce of before a restart is no guessing.
      if (!known || sessions.lastRefusal !== 'nonce') limiter.fail(rule, counted)
      return unproven ?? failure('stranger')
    }
    if (known.state === 'waiting') return done({ state: 'waiting' } satisfies SessionAnswer)
    if (known.state !== 'active') return failure(known.state)
    const { token } = sessions.grant(key, [])
    return {
      status: GUEST_STATUS.ok, body: { state: 'in', token, ttlMs: SESSION_TTL_MS } satisfies SessionAnswer,
      then: () => {
        const v = o.book.verifyKey(key)
        if ('guest' in v && o.book.cameIn(v.guest.id)) o.log.add({ guest: v.guest.id, share: null, kind: 'join', detail: '' })
      }
    }
  }

  return {
    quota: QUOTA,
    who(req) {
      const key = req.headers[KEY_HEADER]
      if (typeof key === 'string' && KEY_ID.test(key)) {
        try {
          if (o.book.keyed(key)) return KEYED + key
        } catch {
          // as one that is not known
        }
      }
      return sourceOf(req)
    },
    isGuests: (who) => who.startsWith(KEYED),
    ping(req) {
      const ping = req.headers[PING_HEADER]
      return typeof ping === 'string' && PING.test(ping) ? done({ ping }) : 'refused'
    },
    routes: {
      '/guest/challenge': (_who, b) => done({ nonce: sessions.challenge(typeof b?.key === 'string' ? b.key : '').nonce }),
      '/guest/join': (_who, b, req) => join(b ?? {}, sourceOf(req)),
      '/guest/session': (_who, b, req) => signIn(b ?? {}, sourceOf(req))
    },
    enter(_who, token) {
      const s = sessions.verify(token)
      // From here on it is about the guest: their session may end meanwhile.
      return s ? { pass: () => o.book.verifyKey(s.deviceId) } : { error: 'session' }
    },
    dropAll: () => sessions.dropAll(),
    close: stop
  }
}
