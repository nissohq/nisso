import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

/**
 * Tickets that let a paired phone open one published app (spec: phone navigation, Task A2). A ticket is the only
 * authority of `/api/app/<ticket>/…`, so it is narrow: ONE app at ONE version, for the device that asked for it (not for
 * one session: the phone renews its session every few minutes, and the ticket goes on). Each use renews it by `idleMs`, never past `maxMs` from its issue. Everything lives in memory: a restart ends
 * every ticket, and the phone asks for a new one. Only a hash of each ticket is kept.
 */
export const APP_TICKET_IDLE_MS = 10 * 60_000
export const APP_TICKET_MAX_MS = 60 * 60_000
export const MAX_APP_TICKETS_PER_DEVICE = 50
/** Ended tickets remembered per device (see `wasIssued`), each for `maxMs` after it ended. */
export const MAX_APP_TICKET_TOMBSTONES = 50

/** 32 random bytes, base64url. */
const TICKET = /^[A-Za-z0-9_-]{43}$/

export interface AppTicket {
  deviceId: string
  slug: string
  version: number
}

export interface AppTickets {
  issue(deviceId: string, slug: string, version: number): { ticket: string; expiresAt: number }
  /** What the ticket opens, renewing it; null when it is unknown, expired or ended. */
  check(ticket: string): AppTicket | null
  /** The device was revoked or unpaired: its tickets end at once. */
  endDevice(deviceId: string): void
  /**
   * Whether this ticket was issued here: live, or ended (expired, dropped, its device gone) within the last `maxMs`.
   * Neither renews nor opens anything; it tells a page that outlived its ticket from somebody guessing.
   */
  wasIssued(ticket: string): boolean
}

interface Held extends AppTicket {
  hash: Buffer
  issuedAt: number
  expiresAt: number
}

const hashOf = (ticket: string): Buffer => createHash('sha256').update(ticket, 'utf8').digest()

export function createAppTickets(o: { now?: () => number; idleMs?: number; maxMs?: number } = {}): AppTickets {
  const now = o.now ?? Date.now
  const idleMs = o.idleMs ?? APP_TICKET_IDLE_MS
  const maxMs = o.maxMs ?? APP_TICKET_MAX_MS
  /** By the hex of the ticket's hash; insertion order is issue order (the oldest first). */
  const held = new Map<string, Held>()
  /** Ended tickets by the same key: their device and until when they are remembered. Oldest first. */
  const ended = new Map<string, { deviceId: string; until: number }>()

  const end = (key: string, t: Held, at: number): void => {
    held.delete(key)
    ended.delete(key)
    ended.set(key, { deviceId: t.deviceId, until: at + maxMs })
    for (const [k, x] of ended) if (x.until <= at) ended.delete(k)
    const theirs = [...ended].filter(([, x]) => x.deviceId === t.deviceId)
    for (const [k] of theirs.slice(0, Math.max(0, theirs.length - MAX_APP_TICKET_TOMBSTONES))) ended.delete(k)
  }
  const dropWhere = (gone: (t: Held) => boolean): void => {
    const at = now()
    for (const [k, t] of held) if (gone(t)) end(k, t, at)
  }

  return {
    issue(deviceId, slug, version) {
      const t = now()
      dropWhere((x) => x.expiresAt <= t)
      const ticket = randomBytes(32).toString('base64url')
      const hash = hashOf(ticket)
      const expiresAt = Math.min(t + idleMs, t + maxMs)
      held.set(hash.toString('hex'), { deviceId, slug, version, hash, issuedAt: t, expiresAt })
      const mine = [...held].filter(([, x]) => x.deviceId === deviceId)
      for (const [k, x] of mine.slice(0, Math.max(0, mine.length - MAX_APP_TICKETS_PER_DEVICE))) end(k, x, t)
      return { ticket, expiresAt }
    },
    check(ticket) {
      if (typeof ticket !== 'string' || !TICKET.test(ticket)) return null
      const hash = hashOf(ticket)
      const key = hash.toString('hex')
      const t = held.get(key)
      if (!t || !timingSafeEqual(t.hash, hash)) return null
      const at = now()
      if (t.expiresAt <= at) {
        end(key, t, at)
        return null
      }
      t.expiresAt = Math.min(at + idleMs, t.issuedAt + maxMs)
      return { deviceId: t.deviceId, slug: t.slug, version: t.version }
    },
    endDevice(deviceId) {
      dropWhere((x) => x.deviceId === deviceId)
    },
    wasIssued(ticket) {
      if (typeof ticket !== 'string' || !TICKET.test(ticket)) return false
      const hash = hashOf(ticket)
      const key = hash.toString('hex')
      const live = held.get(key)
      if (live) return timingSafeEqual(live.hash, hash)
      const gone = ended.get(key)
      return !!gone && gone.until > now()
    }
  }
}
