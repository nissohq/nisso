import type { GuestToolCall, OfferedServer } from '../../../shared/sharing-protocol'
import type { Clock } from './clock'

// Whether a call of one of the guest's own tools may run. The host names a key and a session; that alone proves nothing.
// What counts is what this app itself sent and saw end, and what the guest offered and allowed.

/** A turn that never ended in the eyes of this app counts no longer than this after its message was sent. */
export const TURN_MAX_MS = 30 * 60_000
/** Keys of one conversation that may wait for their turn: more is no person's typing. */
const KEYS = 50
/** Turn events kept per conversation, for a submit whose answer comes after its turn began. */
const LOG = 20

const at = (connection: string, session: string): string => `${connection}\n${session}`

interface Turn {
  key: string
  /** The bot of the conversation it was sent in: a call naming another bot is not of this turn. */
  share: string
  sent: number
}
interface TurnEvent {
  seq: number
  kind: 'start' | 'end'
  /** A start that no submit answered later may take: it took a queued key, or it is the engine's. */
  claimed: boolean
}
interface Conversation {
  /** Sent, and waiting for their turn, oldest first. */
  queue: Turn[]
  /** The key whose turn runs now; null: none, or one of nobody's (a background job). */
  running: Turn | null
  log: TurnEvent[]
  /** The host's id of the turn that began last (null: the engine's, announced without one), and whether it runs. */
  turn: { id: string | null; open: boolean } | null
}

/**
 * What this app itself sent, and which of its turns runs now, as the host's events of the conversation say. The host's
 * word is never enough: a key is held only when this app sent it in that conversation, and only while its turn runs.
 */
export class TurnWindows {
  readonly #clock: Clock
  /** By connection and session (as the view knows it). */
  readonly #convs = new Map<string, Conversation>()
  /** By connection and the host's later id of a session: the id the view knows. */
  readonly #aliases = new Map<string, string>()
  /** Of every event, across conversations: only grows. */
  #seq = 0

  constructor(clock: Clock) {
    this.#clock = clock
  }

  #conv(connection: string, session: string): Conversation {
    const k = at(connection, this.viewOf(connection, session))
    let c = this.#convs.get(k)
    if (!c) this.#convs.set(k, (c = { queue: [], running: null, log: [], turn: null }))
    return c
  }

  /** Taken before a submit is sent; given back to `sent`, so that a turn that began before the answer counts. */
  since(_connection: string, _session: string): number {
    return this.#seq
  }

  /** A submit the host accepted (`streaming` or `queued`); `since` was taken before it was sent. */
  sent(connection: string, session: string, key: string, since: number, share: string): void {
    const c = this.#conv(connection, session)
    if (c.running?.key === key || c.queue.some((x) => x.key === key)) return
    const turn = { key, share, sent: this.#clock.now() }
    // Its turn may have begun before the answer came: a start since then that took no queued key.
    const start = c.log.find((e) => e.seq > since && e.kind === 'start' && !e.claimed)
    if (start) {
      start.claimed = true
      // Anything after that start (an end, another start) means its turn is over.
      if (!c.log.some((e) => e.seq > start.seq)) c.running = turn
      return
    }
    c.queue.push(turn)
    if (c.queue.length > KEYS) c.queue.shift()
  }

  /**
   * message.start, with the host's id of the turn. A message's turn is announced once, with one: the oldest queued key
   * runs. One that the engine begins by itself (a background job) is announced first without an id, then with one, as
   * the host's guest-calls.ts reads it: it takes no key, and is nobody's.
   */
  started(connection: string, session: string, turnId: string | null): void {
    const c = this.#conv(connection, session)
    const t = c.turn
    if (t && turnId !== null && (t.id === turnId || (t.open && t.id === null))) {
      t.id = turnId // the same turn, announced again
      return
    }
    c.turn = { id: turnId, open: true }
    c.running = turnId === null ? null : (c.queue.shift() ?? null)
    this.#note(c, 'start', turnId === null || c.running !== null)
  }

  /** message.complete, error, readonly, forwarded: the turn that ran is over; a queued one stays queued. */
  ended(connection: string, session: string): void {
    const c = this.#conv(connection, session)
    c.running = null
    if (c.turn) c.turn.open = false
    this.#note(c, 'end', false)
  }

  /** The guest interrupted, the conversation is no longer watched, or events were missed: every key goes. */
  stopped(connection: string, session: string): void {
    this.#convs.delete(at(connection, this.viewOf(connection, session)))
  }

  dropped(connection: string): void {
    const prefix = at(connection, '')
    for (const k of [...this.#convs.keys()]) if (k.startsWith(prefix)) this.#convs.delete(k)
    for (const k of [...this.#aliases.keys()]) if (k.startsWith(prefix)) this.#aliases.delete(k)
  }

  /** A key of this app's is queued or running there, within TURN_MAX_MS: its events are still to be watched. */
  busy(connection: string, session: string): boolean {
    const c = this.#convs.get(at(connection, this.viewOf(connection, session)))
    const now = this.#clock.now()
    return !!c && [...c.queue, ...(c.running ? [c.running] : [])].some((t) => now - t.sent < TURN_MAX_MS)
  }

  /** The key's turn runs, in a conversation of the bot `share`, and it was sent less than TURN_MAX_MS ago. */
  holds(connection: string, session: string, key: string, share: string): boolean {
    const r = this.#convs.get(at(connection, this.viewOf(connection, session)))?.running
    return !!r && r.key === key && r.share === share && this.#clock.now() - r.sent < TURN_MAX_MS
  }

  /**
   * The host now calls the conversation `hostId` (the engine does, when it compresses). Refused (false) when `hostId` is
   * another conversation this app knows, or already another's alias.
   */
  alias(connection: string, session: string, hostId: string): boolean {
    const view = this.viewOf(connection, session)
    if (hostId === session || hostId === view) return true
    const taken = this.#aliases.get(at(connection, hostId))
    if (taken !== undefined) return taken === view
    if (this.#convs.has(at(connection, hostId))) return false
    this.#aliases.set(at(connection, hostId), view)
    return true
  }

  /** The id under which the view knows a session the host names. */
  viewOf(connection: string, session: string): string {
    return this.#aliases.get(at(connection, session)) ?? session
  }

  #note(c: Conversation, kind: TurnEvent['kind'], claimed: boolean): void {
    c.log.push({ seq: ++this.#seq, kind, claimed })
    if (c.log.length > LOG) c.log.shift()
  }
}

export type Verdict = { run: true } | { ask: true } | { refuse: 'notOffered' | 'notInTurn' }

/** Offered first, then the turn, then the guest's own "always"; a read-only hint never skips the question. */
export function judge(o: { offered: OfferedServer[]; always: Record<string, string[]>; inTurn: boolean }, call: GuestToolCall): Verdict {
  const server = o.offered.find((s) => s.name === call.server)
  if (!server || !server.tools.some((t) => t.name === call.tool)) return { refuse: 'notOffered' }
  if (!o.inTurn) return { refuse: 'notInTurn' }
  const always = Object.hasOwn(o.always, call.server) ? o.always[call.server] : []
  return Array.isArray(always) && always.includes(call.tool) ? { run: true } : { ask: true }
}
