import fs from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { LocalizedError } from '../../shared/i18n/errors'
import { StateFile, stateFilesFrozen } from '../state-file'

/** `guestTools`: the engine marked it, as the guest's own tools were on offer in it; a new id of it keeps that. */
const sessionSchema = z.object({ id: z.string().min(1), share: z.string().min(1), promptRevision: z.number().int(), guestTools: z.boolean().optional() })
const dataSchema = z.object({
  version: z.literal(1),
  sessions: z.array(sessionSchema),
  used: z.record(z.string(), z.object({ day: z.string(), used: z.number().int().min(0) })),
  /** Of the messages of the last hour the hash of their key; `sent`: the engine took it. */
  keys: z.array(z.object({ hash: z.string(), share: z.string(), at: z.number(), sent: z.boolean() })).default([]),
  /** What each guest uploaded. */
  uploads: z.record(z.string(), z.object({ day: z.string(), bytes: z.number().int().min(0), files: z.number().int().min(0).default(0) })).default({})
})
type Data = z.infer<typeof dataSchema>
/** A conversation of a guest's, and the share's promptRevision under which it began. */
export type GuestSession = z.infer<typeof sessionSchema>

/** What was counted for one message or turn. */
export interface Charge {
  readonly share: string
  readonly day: string
}

/** How many conversations of a share may wait for their first message. */
const MAX_UNSENT = 20

const HOUR_MS = 60 * 60 * 1000
/** Of one share. The conversations that were not used for the longest are forgotten. */
const MAX_KEYS = 500
const MAX_SESSIONS = 2000

/** The last `max` of each share. */
function lastOf<T extends { share: string }>(list: T[], max: number): T[] {
  const n = new Map<string, number>()
  return [...list].reverse().filter((x) => {
    n.set(x.share, (n.get(x.share) ?? 0) + 1)
    return n.get(x.share)! <= max
  }).reverse()
}

/** The day on this machine's calendar. */
function dayOf(at: number, plus = 0): string {
  const d = new Date(at)
  d.setDate(d.getDate() + plus)
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')).join('-')
}

/**
 * Which conversations are the guests', and how much of today's limit each share used up, in
 * `<userData>/sharing-sessions.json`. A conversation that is not in here is nobody's. A file that cannot be read is an
 * error, never an empty one. One instance at a time.
 */
export class GuestSessions {
  private readonly file: StateFile
  private data: Data | null = null
  private isDirty = false
  private byId = new Map<string, GuestSession>()
  /** Begun, but without a message yet: the engine forgets such a conversation too. Oldest first. */
  private readonly unsent = new Map<string, GuestSession>()

  constructor(
    userData: string,
    private readonly now: () => number = Date.now
  ) {
    this.file = new StateFile(join(userData, 'sharing-sessions.json'))
  }

  find(id: string): GuestSession | null {
    this.load()
    return this.byId.get(id) ?? this.unsent.get(id) ?? null
  }

  /** A new one; it is stored with its first message. Gives the id of one that has to go for it, if any. */
  add(session: GuestSession): string | null {
    this.load()
    this.unsent.set(session.id, session)
    const waiting = [...this.unsent.values()].filter((s) => s.share === session.share)
    if (waiting.length <= MAX_UNSENT) return null
    this.unsent.delete(waiting[0].id)
    return waiting[0].id
  }

  /** The newest conversation of the share without a message. */
  empty(share: string): GuestSession | null {
    return [...this.unsent.values()].filter((s) => s.share === share).at(-1) ?? null
  }

  /** The engine goes on with a conversation under another id. */
  rename(id: string, from: GuestSession): void {
    this.change((d) => { d.sessions.push({ ...from, id }) })
  }

  /** The engine marked it: the guest's own tools were on offer in it. */
  usedTools(id: string): void {
    const waiting = this.unsent.get(id)
    if (waiting) waiting.guestTools = true
    this.load()
    const stored = this.byId.get(id)
    if (!stored || stored.guestTools === true) return
    this.change((d) => {
      for (const s of d.sessions) if (s.id === id) s.guestTools = true
    })
  }

  /** How much of today's limit is used. */
  used(share: string): number {
    const { used } = this.load()
    return Object.hasOwn(used, share) && this.isToday(used[share].day) ? used[share].used : 0
  }

  /** Counts one message or turn of this conversation. It is on the disk when this returns, with the hash of its key. */
  charge(session: GuestSession, key?: string): Charge {
    const n = this.used(session.share)
    let day = dayOf(this.now())
    this.change((d) => {
      const old = Object.hasOwn(d.used, session.share) ? d.used[session.share] : null
      if (old && this.isToday(old.day)) day = old.day
      d.used[session.share] = { day, used: n + 1 }
      const known = d.sessions.find((s) => s.id === session.id)
      d.sessions = [...d.sessions.filter((s) => s !== known), known ?? session]
      if (key !== undefined) d.keys.push({ hash: key, share: session.share, at: this.now(), sent: false })
    })
    this.unsent.delete(session.id)
    return { share: session.share, day }
  }

  /** What became of the message with this key: whether the engine took it. Null when there was none lately. */
  keyed(key: string): { sent: boolean } | null {
    return this.load().keys.find((k) => k.hash === key && this.isRecent(k.at)) ?? null
  }

  /** The engine took the message. It is on the disk with what is counted next, or after `flush`. */
  sent(key: string): void {
    for (const k of this.load().keys) if (k.hash === key) this.isDirty = k.sent = true
  }

  flush(): void {
    if (this.isDirty) this.change(() => undefined)
  }

  /** What the guest uploaded today. */
  uploaded(guest: string): { bytes: number; files: number } {
    const { uploads } = this.load()
    return Object.hasOwn(uploads, guest) && this.isToday(uploads[guest].day) ? uploads[guest] : { bytes: 0, files: 0 }
  }

  /** Counts a file, whatever becomes of it. */
  upload(guest: string, bytes: number): void {
    const { bytes: b, files } = this.uploaded(guest)
    this.change((d) => {
      const old = Object.hasOwn(d.uploads, guest) ? d.uploads[guest].day : ''
      d.uploads[guest] = { day: this.isToday(old) ? old : dayOf(this.now()), bytes: b + bytes, files: files + 1 }
    })
  }

  /** It came to nothing. `key`: and may be tried again with that. */
  refund(c: Charge, key?: string): void {
    this.change((d) => {
      if (key !== undefined) d.keys = d.keys.filter((k) => k.hash !== key)
      const u = Object.hasOwn(d.used, c.share) ? d.used[c.share] : null
      if (u && u.day === c.day && u.used > 0) u.used--
    })
  }

  /** The share is no more. */
  forget(share: string): void {
    for (const s of [...this.unsent.values()]) if (s.share === share) this.unsent.delete(s.id)
    const d = this.load()
    if (!Object.hasOwn(d.used, share) && !d.sessions.some((s) => s.share === share)) return
    this.change((x) => {
      x.sessions = x.sessions.filter((s) => s.share !== share)
      x.keys = x.keys.filter((k) => k.share !== share)
      delete x.used[share]
    })
  }

  /** Also tomorrow, as this machine's clock may be set back a little around midnight. */
  private isToday(day: string): boolean {
    return day === dayOf(this.now()) || day === dayOf(this.now(), 1)
  }

  private isRecent(at: number): boolean {
    return Math.abs(this.now() - at) < HOUR_MS
  }

  private change(how: (d: Data) => void): void {
    const next = structuredClone(this.load())
    how(next)
    next.keys = lastOf(next.keys.filter((k) => this.isRecent(k.at)), MAX_KEYS)
    next.sessions = lastOf(next.sessions, MAX_SESSIONS)
    for (const [guest, u] of Object.entries(next.uploads)) if (!this.isToday(u.day)) delete next.uploads[guest]
    // StateFile.write drops what is written during a move, and says nothing.
    if (stateFilesFrozen()) throw new LocalizedError('sharing.moving')
    this.file.write(next, 0o600)
    this.isDirty = false
    this.take(next)
  }

  private take(d: Data): Data {
    this.data = d
    this.byId = new Map(d.sessions.map((s) => [s.id, s]))
    return d
  }

  // Not StateFile.read: that takes a broken file for a missing one.
  private load(): Data {
    if (this.data) return this.data
    let text: string
    try {
      text = fs.readFileSync(this.file.path, 'utf8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return this.take({ version: 1, sessions: [], used: {}, keys: [], uploads: {} })
      throw new LocalizedError('sharing.storeBroken')
    }
    try {
      return this.take(dataSchema.parse(JSON.parse(text)))
    } catch {
      throw new LocalizedError('sharing.storeBroken')
    }
  }
}
