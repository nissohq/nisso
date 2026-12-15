import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import type { ChatEvent, OpenedSession, ServerRequest, SessionListItem } from '../../shared/chat'
import { decodeError } from '../../shared/i18n/errors'
import { isUnlimited, type Share } from '../../shared/sharing'
import type { SharingLogRow } from '../../shared/sharing-host'
import {
  forbiddenText, GUEST_EVENTS, GUEST_MCP_LIMITS, GUEST_MCP_SERVER, GUEST_PROTOCOL, parseOffer,
  type GuestBot, type GuestErrorCode, type GuestHello, type GuestOpened, type GuestPush, type GuestQuestion, type GuestRpc, type GuestSessionRow,
  type GuestToolCall, type GuestToolOutcome, type OfferedServer
} from '../../shared/sharing-protocol'
import type { ChatService } from '../chat/service'
import { isUpload } from './guest-files'
import type { Charge, GuestSession, GuestSessions } from './guest-sessions'
import { answerFromGuest, eventForGuest, questionForGuest, questionsOf, rowForGuest } from './guest-view'
import type { Guest } from './guests'
import type { SharingLog } from './log'
import type { ShareService } from './service'

const HOUR_MS = 60 * 60 * 1000
const MAX_TEXT = 100_000
const MAX_FILES = 20
const MAX_KEY = 200
/** How soon after a turn the next one begins that answers what was steered into it too late. */
const STEERED_MS = 10_000
/** How many rows ChatService.sessions gives at once, and how many such pages are looked through. */
const PAGE = 50
const MAX_PAGES = 40
/** Of one guest: new conversations in an hour, those that are open, and those with a turn. The engine itself has
 *  no limit for what is open over Nisso's connection, but lets go of others for it (max_live_sessions). */
const MAX_NEW = 30
const MAX_OPEN = 8
const MAX_AT_WORK = 4
/** How soon a message that was sent begins its turn, or is taken for lost. */
const BEGINS_MS = 60_000

/** Why a guest does not get what they asked for. */
export class GuestError extends Error {
  constructor(readonly code: GuestErrorCode) {
    super(code)
  }
}

/** A call that was let in. */
export interface Caller {
  guest: Guest
  /** Throws once they may not come in any more. To be asked again after every wait. */
  check(): void
}

export type GuestChat = Pick<
  ChatService,
  'open' | 'create' | 'close' | 'guestGoesOn' | 'older' | 'sessions' | 'submit' | 'steer' | 'interrupt' | 'respond' | 'clientGone' | 'profileOf' | 'isRunning' | 'pendingMethod' | 'on' | 'off'
>

export interface BotCard {
  name: string
  description: string
  avatar: string | null
}

export interface GuestCallsDeps {
  shares: Pick<ShareService, 'list' | 'get'>
  chat: GuestChat
  sessions: GuestSessions
  log: Pick<SharingLog, 'add'>
  hostName(): string
  /** How a bot of the owner's is shown. */
  bot(profile: string): Promise<BotCard>
  /** Whether this guest may come in now. */
  isIn(guest: string): boolean
  /** To the guest that has this share. */
  push(share: string, p: GuestPush): void
  /** To this guest, whichever of their shares it is about. */
  tell?(guest: string, p: GuestPush): void
  /** Where the guest's own tools are offered to the shares' bots. */
  tools?: GuestToolsOffer
  /** The engine's mark of the profile holds the session: the guest's own tools were on offer in it. Null: it cannot be read. */
  marked?(profile: string, session: string): boolean | null
  /** The engine's id of the turn that nisso_jail recorded last for the conversation, as each turn begins, and whether it
   * ended; null for none. Throws when it cannot be read. */
  turnOf?(profile: string, session: string): { turn: string; ended: boolean } | null
  now?(): number
  /** Prints what went wrong, though not each time. */
  complain?(what: string, e: unknown): void
}

/** Prints errors, each kind at most once a minute: whoever causes them does not fill the app's log. */
export function complainer(now: () => number = Date.now): (what: string, e: unknown) => void {
  const last = new Map<string, { at: number; more: number }>()
  return (what, e) => {
    const at = now()
    const l = last.get(what)
    if (l && Math.abs(at - l.at) < 60_000) return void l.more++
    last.set(what, { at, more: 0 })
    console.error(`[sharing] ${what}${l?.more ? ` (and ${l.more} times before)` : ''}:`, e instanceof Error ? e.message : e)
  }
}

/** What the guests' offers go to: the endpoint of their own tools. */
export interface GuestToolsOffer {
  /** Returns how many tools are offered. */
  setOffer(share: string, servers: OfferedServer[]): number
  /** The offer goes, and the calls that wait end as 'gone'. */
  clear(share: string): void
}

/** A call of a guest's tool that was sent to the guest. */
interface ToolCall {
  guest: string
  share: string
  end(o: GuestToolOutcome): void
  /** It ends as 'gone', and the guest is told to stop it. */
  cancel(): void
}

const REASONS: ReadonlySet<string> = new Set(['refused', 'notOffered', 'notInTurn', 'failed', 'timeout', 'gone'])

/** What the guest answered to a call, as it may be passed on; 'tooBig' over the limit, null if it is none. */
function outcomeOf(v: unknown): GuestToolOutcome | 'tooBig' | null {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return null
  const o = v as Record<string, unknown>
  if (o.ok === false) return typeof o.reason === 'string' && REASONS.has(o.reason) ? { ok: false, reason: o.reason as Extract<GuestToolOutcome, { ok: false }>['reason'] } : null
  if (o.ok !== true || typeof o.text !== 'string' || typeof o.isError !== 'boolean') return null
  const dropped = o.dropped === undefined ? 0 : o.dropped
  if (typeof dropped !== 'number' || !Number.isSafeInteger(dropped) || dropped < 0) return null
  if (o.text.length > GUEST_MCP_LIMITS.result) return 'tooBig'
  return { ok: true, text: o.text, isError: o.isError, dropped }
}

/** The engine's name of a tool of the guest's: the endpoint's calls are logged as `<server>/<tool>`. */
const GUEST_TOOL_PREFIX = `mcp__${GUEST_MCP_SERVER}__`

/** A message that was counted, and pays for one turn. */
interface Ticket {
  charge: Charge
  /** The hash of the guest's key, as stored. */
  key: string
  /** The guest's own key, which a call of the guest's tools in the turn it pays for carries. */
  guestKey: string
  at: number
  used: boolean
  /** It goes into the turn that runs, and pays for another only if it came too late for that. */
  steered: boolean
  /** What nisso_jail had recorded for the conversation as the message was counted, before it was sent: the engine's id of a
   * turn before the one it pays for, as the engine cannot record a turn before its message came. Undefined: it could not
   * be told. */
  before: string | null | undefined
}

interface Turn {
  id: string | null
  /** The guest's key of the message that paid for it; null: none did (a background job's, say). */
  key: string | null
  /** What nisso_jail had recorded before the message that pays for it was sent: the engine's id of a turn before it, which
   * no call of this one carries. Undefined: it could not be told, and no call passes. */
  before: string | null | undefined
  /** The engine's id of the turn, once a call of it passed: it has one. */
  engine?: string
  /** The engine's id of the turn before it, as far as one is known: a call of that one, left over, gets nothing. */
  prior?: string
  open: boolean
  /** It may not run. */
  stopped: boolean
  endedAt: number
}

type Calls = { [M in keyof GuestRpc]: (c: Caller, ...args: unknown[]) => ReturnType<GuestRpc[M]> | Promise<ReturnType<GuestRpc[M]>> }

export const clientOf = (guest: string): string => `guest:${guest}`

const revisionOf = (s: Share): number => s.promptRevision ?? 1

/** The chat service says of this error that the message surely did not go out. */
const isUnsent = (e: unknown): boolean => (e as { notSent?: unknown } | null)?.notSent === true

/** An engine's error as a guest gets it: what went wrong is the host's business. */
function asGuestError(e: unknown, complain: (what: string, e: unknown) => void): GuestError {
  if (e instanceof GuestError) return e
  switch (decodeError(e)?.code) {
    case 'chat.sessionNotFound':
    case 'chat.notActive':
    case 'sharing.guestChat':
      return new GuestError('notFound')
    case 'chat.readOnly':
    case 'chat.sessionSettling':
    case 'chat.tooManySessions':
    case 'sessions.tryAgain':
    case 'sessions.engineStarting':
      return new GuestError('busy')
  }
  complain('a call of a guest failed', e)
  return new GuestError('failed')
}

/** What the guests ask for, and what they are told unasked. Nothing in here is done for a guest that was not let in. */
export class GuestCalls {
  /** What was answered to a message with this key, so that it is not sent twice. */
  private readonly sent = new Map<string, { at: number; answer: Promise<unknown> }>()
  private readonly tickets = new Map<string, Ticket[]>()
  private readonly turns = new Map<string, Turn>()
  private readonly questions = new Map<string, { session: string; question: GuestQuestion }>()
  /** The open approvals of each conversation. */
  private readonly approvals = new Map<string, Set<string>>()
  /** Until when the last new conversation of each share is being made. */
  private readonly making = new Map<string, Promise<unknown>>()
  /** When each guest got new conversations. */
  private readonly made = new Map<string, number[]>()
  /** The calls of the guests' tools that wait for the guest. */
  private readonly toolCalls = new Map<string, ToolCall>()
  /** The shares with an offer of the guest's. */
  private readonly offered = new Set<string>()
  /** What the guests opened, and how often; the longest unused first. */
  private readonly views = new Map<string, { guest: string; n: number }>()
  private readonly complain: (what: string, e: unknown) => void
  private readonly listeners: [string, (...args: any[]) => void][] = [
    ['event', (e: ChatEvent) => this.safely(() => this.onEvent(e))],
    ['request', (session: string, r: ServerRequest) => this.safely(() => this.onRequest(session, r))],
    ['guestRequest', (session: string, r: ServerRequest) => this.safely(() => this.onQuestion(session, r))],
    ['settled', (session: string, id: string) => this.safely(() => this.onSettled(session, id))]
  ]

  constructor(private readonly d: GuestCallsDeps) {
    this.complain = d.complain ?? complainer()
    for (const [event, cb] of this.listeners) d.chat.on(event, cb)
    d.chat.guestGoesOn = (id) => this.goesOn(id)
  }

  close(): void {
    for (const [event, cb] of this.listeners) this.d.chat.off(event, cb)
    this.d.chat.guestGoesOn = null
  }

  /** The guest's views were closed. */
  gone(guest: string): void {
    for (const [id, v] of [...this.views]) if (v.guest === guest) this.views.delete(id)
  }

  /** The guest has no socket any more: what they offered goes, and their calls end. */
  offline(guest: string): void {
    for (const c of [...this.toolCalls.values()]) if (c.guest === guest) c.cancel()
    for (const share of [...this.offered]) {
      let s: Share | null = null
      try {
        s = this.d.shares.get(share)
      } catch {
        // whose it is cannot be told: it goes
      }
      if (!s || s.guestId === guest) this.withdraw(share)
    }
  }

  /** Whether a call of this guest's waits for their answer. */
  waits(guest: string): boolean {
    return [...this.toolCalls.values()].some((c) => c.guest === guest)
  }

  /** After any change: what may not be offered or called any more goes. */
  review(): void {
    for (const share of [...this.offered]) if (!this.mayLend(share)) this.withdraw(share)
    for (const c of [...this.toolCalls.values()]) {
      if (!this.mayLend(c.share) || !this.isGuestOf(c.guest, c.share)) {
        this.withdraw(c.share)
        c.cancel()
      }
    }
  }

  private isGuestOf(guest: string, share: string): boolean {
    try {
      return this.d.shares.get(share)?.guestId === guest
    } catch {
      return false
    }
  }

  /**
   * The guest's key of the message that started this turn, while it runs, of a conversation of this share; null for a
   * turn of another share's, one that has ended or may not run, and one that no message of the guest's started.
   *
   * `turn` is the engine's own id of it, which its hook stamps; message.start gives another (test_guest_tools_pin.py). The
   * engine states which turn runs (Ruling R9): nisso_jail records the engine's id of each turn as it begins, before the model
   * is asked, and notes its end. A call passes only when its id, one of this conversation's, is the one recorded now, of
   * a turn that has not ended, recorded after the guest's message was counted, and is not the id of the turn before: a
   * call left over from a turn before, or stamped by anything else, carries another id. What was recorded before is read
   * before the message is sent, as the host may hear of its turn only after the engine recorded it.
   */
  turnKey(session: string, turn: string, share: string): string | null {
    const own = this.d.sessions.find(session)
    if (own?.share !== share || !this.mayLend(share)) return null
    const t = this.turns.get(session)
    if (!t || !t.open || t.stopped || t.key === null || t.before === undefined) return null
    // A turn whose end the host did not hear of, under this id, is over too.
    if (!this.d.chat.isRunning(session)) return null
    if (!turn.startsWith(`${session}:`) || turn === t.prior || (t.engine !== undefined && t.engine !== turn)) return null
    const now = this.recordedTurn(own)
    if (!now || now.ended || now.turn !== turn || now.turn === t.before) return null
    t.engine = turn
    return t.key
  }

  /** What nisso_jail recorded as the conversation's turn; undefined when it cannot be told. */
  private recordedTurn(own: GuestSession): { turn: string; ended: boolean } | null | undefined {
    try {
      const share = this.d.shares.get(own.share)
      if (!share || !this.d.turnOf) return undefined
      return this.d.turnOf(share.profile, own.id)
    } catch {
      return undefined
    }
  }

  /** Sends the call to the guest of the share, and waits for the answer until `signal` ends it. */
  relay(share: string, call: GuestToolCall, signal: AbortSignal): Promise<GuestToolOutcome> {
    const gone: GuestToolOutcome = { ok: false, reason: 'gone' }
    const s = this.d.shares.get(share)
    const own = this.d.sessions.find(call.session)
    if (!s || own?.share !== share || signal.aborted || !this.mayLend(share)) return Promise.resolve(gone)
    if (this.toolCalls.has(call.id)) return Promise.resolve({ ok: false, reason: 'failed' })
    this.noteTools(own)
    this.log(share, 'tool', `${call.server}/${call.tool}`)
    return new Promise((resolve) => {
      const c: ToolCall = {
        guest: s.guestId, share,
        end: (o) => {
          if (this.toolCalls.get(call.id) !== c) return
          this.toolCalls.delete(call.id)
          signal.removeEventListener('abort', c.cancel)
          resolve(o)
        },
        cancel: () => {
          if (this.toolCalls.get(call.id) !== c) return
          c.end(gone)
          this.d.tell?.(s.guestId, { type: 'mcpCancel', call: call.id })
        }
      }
      this.toolCalls.set(call.id, c)
      signal.addEventListener('abort', c.cancel, { once: true })
      this.d.push(share, { type: 'mcpCall', share, call })
    })
  }

  /** The share is ready and allows the guest's tools, and its guest may come in. */
  private mayLend(share: string): boolean {
    try {
      const s = this.d.shares.get(share)
      return s !== null && s.state === 'ready' && s.guestMcp && this.d.isIn(s.guestId)
    } catch {
      return false
    }
  }

  private withdraw(share: string): void {
    this.offered.delete(share)
    try {
      this.d.tools?.clear(share)
    } catch (e) {
      this.complain("a guest's offer could not be withdrawn", e)
    }
  }

  /**
   * Whether the engine marked the conversation; the first time it is seen so, it is kept and the guest is told. A mark that
   * cannot be read counts as one for now (fail closed), but is neither kept nor told. Never throws.
   */
  private noteTools(own: GuestSession): boolean {
    if (own.guestTools === true) return true
    try {
      const share = this.d.shares.get(own.share)
      const marked = share && this.d.marked ? this.d.marked(share.profile, own.id) : false
      if (marked === null) return true
      if (!share || !marked) return false
      this.d.sessions.usedTools(own.id)
      this.d.push(share.id, { type: 'guestTools', session: own.id })
      return true
    } catch (e) {
      this.complain("whether the guest's tools were on offer could not be told", e)
      return false
    }
  }

  /** `method`: one of GUEST_METHODS. */
  async call(c: Caller, method: keyof GuestRpc, args: unknown[]): Promise<unknown> {
    try {
      return await this.calls[method](c, ...args)
    } catch (e) {
      throw asGuestError(e, this.complain)
    }
  }

  /** The guest's shares. */
  sharesOf(guest: string): Share[] {
    return this.d.shares.list().filter((s) => s.guestId === guest && s.state !== 'ending')
  }

  /** The share, if it is this guest's. */
  share(guest: string, id: unknown): Share {
    const share = this.sharesOf(guest).find((s) => s.id === id)
    if (!share) throw new GuestError('notFound')
    return share
  }

  /** The share's folder, for a file of this guest's; throws unless it may be used now. */
  folder(guest: string, id: unknown, write: boolean): string {
    const { state, folder } = this.share(guest, id)
    if (state !== 'ready') throw new GuestError('notReady')
    if (write && !folder?.write) throw new GuestError('readOnlyFolder')
    if (!folder) throw new GuestError('notFound')
    return folder.path
  }

  // ---- what a guest may ask for

  private readonly calls: Calls = {
    mcpOffer: (c, id, servers) => {
      const share = this.share(c.guest.id, id)
      if (share.state !== 'ready' || !share.guestMcp || !this.d.tools) throw new GuestError('notReady')
      const offer = parseOffer(servers)
      if (!offer) throw new GuestError('protocol')
      c.check()
      const tools = this.d.tools.setOffer(share.id, offer)
      if (tools > 0) this.offered.add(share.id)
      else this.offered.delete(share.id)
      return { tools }
    },

    mcpResult: (c, id, outcome) => {
      const call = typeof id === 'string' ? this.toolCalls.get(id) : undefined
      if (!call || call.guest !== c.guest.id || !this.sharesOf(c.guest.id).some((s) => s.id === call.share)) throw new GuestError('notFound')
      const o = outcomeOf(outcome)
      if (o === null || o === 'tooBig') {
        call.end({ ok: false, reason: 'failed' })
        throw new GuestError(o === null ? 'protocol' : 'tooBig')
      }
      call.end(o)
      return null
    },

    hello: async (c, protocol) => {
      if (protocol !== GUEST_PROTOCOL) throw new GuestError('protocol')
      const bots = await Promise.all(this.sharesOf(c.guest.id).map((s) => this.botOf(s)))
      const { name, expiresAt } = c.guest
      return { protocol: GUEST_PROTOCOL, hostName: this.d.hostName(), guestName: name, expiresAt, bots } satisfies GuestHello
    },

    sessions: async (c, id, offset) => {
      const share = this.share(c.guest.id, id)
      const from = typeof offset === 'number' && offset > 0 ? Math.floor(offset) : 0
      const rows: GuestSessionRow[] = []
      // From the beginning, as the guest counts only what it was given.
      for (let page = 0; page < MAX_PAGES && rows.length < from + PAGE; page++) {
        const list = await this.d.chat.sessions({ profile: share.profile, offset: page * PAGE })
        rows.push(...list.flatMap((x) => this.rowOf(share, x) ?? []))
        if (list.length < PAGE) break
      }
      return rows.slice(from, from + PAGE)
    },

    open: async (c, session) => {
      const { share } = this.own(c, session)
      return this.opened(c, await this.view(c, share, session as string))
    },

    older: async (c, session, offset) => {
      this.needReady(this.own(c, session).share)
      await this.ensureOpen(c, session)
      const page = await this.d.chat.older(session as string, typeof offset === 'number' ? offset : 0)
      this.own(c, session)
      return { rows: page.rows.map(rowForGuest), hasOlder: page.hasOlder }
    },

    close: (c, session) => {
      this.own(c, session)
      this.d.chat.close(session as string, clientOf(c.guest.id))
      const v = this.views.get(session as string)
      if (v && --v.n <= 0) this.views.delete(session as string)
      return null
    },

    create: async (c, id) => {
      const share = this.share(c.guest.id, id)
      this.needReady(share)
      // One after the other: the second gets the empty one that the first made.
      const made = (this.making.get(share.id) ?? Promise.resolve()).then(() => this.make(c, id))
      const done = made.catch(() => undefined)
      this.making.set(share.id, done)
      try {
        return await made
      } finally {
        if (this.making.get(share.id) === done) this.making.delete(share.id)
      }
    },

    submit: (c, session, text, files, key) =>
      this.once(c, 'submit', session, key, async (mark, hash, guestKey) => {
        const send = await this.message(c, session, text, files, hash, guestKey, false)
        mark(true)
        const { status } = await send((id, body, guest) => this.d.chat.submit(id, body, undefined, { guest }), 'readonly')
        if (status === 'readonly') {
          mark(false)
          throw new GuestError('busy')
        }
        return { status: status === 'queued' ? 'queued' : 'streaming', remaining: this.remaining(c, session) } as const
      }),

    steer: (c, session, text, key) =>
      this.once(c, 'steer', session, key, async (mark, hash, guestKey) => {
        const send = await this.message(c, session, text, [], hash, guestKey, true)
        mark(true)
        const { status } = await send((id, body, guest) => this.d.chat.steer(id, body, { guest }), 'rejected')
        const rejected = status === 'rejected'
        if (rejected) mark(false)
        return { status: rejected ? 'rejected' : 'queued', remaining: this.remaining(c, session) } as const
      }),

    interrupt: async (c, session) => {
      await this.ensureOpen(c, session)
      await this.d.chat.interrupt(session as string)
      this.dropWaiting(session as string)
      return null
    },

    respond: (c, session, id, answer) => {
      const { share } = this.own(c, session)
      this.needReady(share)
      const q = typeof id === 'string' ? this.questions.get(id) : undefined
      if (!q || q.session !== session || this.d.chat.pendingMethod(id as string) !== 'clarify') throw new GuestError('notFound')
      const result = answerFromGuest(answer, q.question)
      if (JSON.stringify(result).length > MAX_TEXT) throw new GuestError('tooBig')
      this.d.chat.respond(id as string, result, { guest: share.profile })
      return null
    }
  }

  private async make(c: Caller, id: unknown): Promise<GuestOpened> {
    c.check()
    const share = this.share(c.guest.id, id)
    this.needReady(share)
    const client = clientOf(c.guest.id)
    const empty = this.d.sessions.empty(share.id)
    if (empty?.promptRevision === revisionOf(share) && this.d.chat.profileOf(empty.id) === share.profile) {
      try {
        return this.opened(c, await this.view(c, share, empty.id))
      } catch (e) {
        // The engine has lost it, or just takes it up again.
        if (asGuestError(e, () => undefined).code !== 'notFound') throw e
      }
    }
    const now = this.now()
    const times = (this.made.get(c.guest.id) ?? []).filter((at) => Math.abs(now - at) < HOUR_MS)
    if (times.length >= MAX_NEW) throw new GuestError('busy')
    this.made.set(c.guest.id, [...times, now])
    const o = await this.d.chat.create(share.profile, undefined, undefined, undefined, client, { guest: share.profile })
    try {
      c.check()
      this.share(c.guest.id, id)
      const gone = this.d.sessions.add({ id: o.storedId, share: share.id, promptRevision: revisionOf(share) })
      if (gone !== null) this.letGo(gone, c.guest.id)
    } catch (e) {
      this.d.chat.close(o.storedId, client)
      throw e
    }
    this.seen(o.storedId, c.guest.id)
    return this.opened(c, o)
  }

  /** The guest has it open now. Too many open ones are not left so. */
  private seen(session: string, guest: string): void {
    const n = this.views.get(session)?.n ?? 0
    this.views.delete(session)
    this.views.set(session, { guest, n: n + 1 })
    const theirs = [...this.views].filter(([, v]) => v.guest === guest).map(([id]) => id)
    let over = theirs.length - MAX_OPEN
    for (const id of theirs) {
      if (over <= 0) break
      if (id === session || this.isAtWork(id)) continue
      this.letGo(id, guest)
      over--
    }
  }

  /** Whether a conversation may be gone on with. */
  private goesOn(session: string): boolean {
    try {
      const own = this.d.sessions.find(session)
      const share = own && this.d.shares.get(own.share)
      return !share || own.promptRevision === revisionOf(share)
    } catch {
      return true // a turn that may not run is stopped all the same
    }
  }

  private letGo(session: string, guest: string): void {
    const n = this.views.get(session)?.n ?? 1
    this.views.delete(session)
    for (let i = 0; i < n; i++) this.d.chat.close(session, clientOf(guest))
  }

  private isAtWork(session: string): boolean {
    return this.d.chat.isRunning(session) || (this.tickets.get(session) ?? []).some((x) => !x.steered && this.now() - x.at < BEGINS_MS)
  }

  /** How many other conversations of the guest are at work. */
  private atWork(guest: string, except: string): number {
    const shares = new Set(this.sharesOf(guest).map((s) => s.id))
    const ids = new Set([...this.tickets.keys(), ...this.turns.keys()])
    return [...ids].filter((id) => id !== except && shares.has(this.d.sessions.find(id)?.share ?? '') && this.isAtWork(id)).length
  }

  private async botOf(s: Share): Promise<GuestBot> {
    const card = await this.d.bot(s.sourceProfile).catch(() => ({ name: s.sourceProfile, description: '', avatar: null }))
    const { memory, terminal, webSearch, mcp, guestMcp, dailyLimit } = s
    const folder = s.folder && { name: basename(s.folder.path), write: s.folder.write }
    return {
      share: s.id, name: card.name, description: card.description, avatar: card.avatar,
      state: s.state === 'ready' ? 'ready' : 'stopped',
      rules: { memory, folder, terminal, webSearch, mcp, guestMcp }, dailyLimit, remaining: this.left(s)
    }
  }

  /** Null unless it is a conversation of the share's guest. */
  private rowOf(share: Share, x: SessionListItem): GuestSessionRow | null {
    if (x.profile !== share.profile) return null
    const { sessions } = this.d
    const known = [x.id, ...(x.lineage ?? [])].map((id) => sessions.find(id)).find((s) => s?.share === share.id)
    if (!known) return null
    if (!sessions.find(x.id)) sessions.rename(x.id, known)
    return { id: x.id, title: x.title, preview: x.preview, lastActive: x.lastActive }
  }

  // ---- whose it is

  private own(c: Caller, session: unknown): { session: GuestSession; share: Share } {
    const own = typeof session === 'string' ? this.d.sessions.find(session) : null
    if (!own) throw new GuestError('notFound')
    return { session: own, share: this.share(c.guest.id, own.share) }
  }

  private needReady(share: Share): void {
    if (share.state !== 'ready') throw new GuestError('notReady')
  }

  private async view(c: Caller, share: Share, session: string): Promise<OpenedSession> {
    this.needReady(share)
    const client = clientOf(c.guest.id)
    // One begun under an old prompt is never gone on with, so the engine need not take it up.
    const old = this.d.sessions.find(session)?.promptRevision !== revisionOf(share)
    const o = await this.d.chat.open(session, share.profile, client, { guest: share.profile, ...(old ? { read: true } : {}) })
    try {
      c.check()
      this.own(c, session)
      if (o.profile !== share.profile) throw new GuestError('notFound')
    } catch (e) {
      this.d.chat.close(session, client)
      throw e
    }
    this.seen(session, c.guest.id)
    return o
  }

  /** The chat service may have let go of it, as after a restart. */
  private async ensureOpen(c: Caller, session: unknown): Promise<void> {
    const { share } = this.own(c, session)
    const profile = this.d.chat.profileOf(session as string)
    if (profile === undefined) await this.view(c, share, session as string)
    else if (profile !== share.profile) throw new GuestError('notFound')
  }

  private opened(c: Caller, o: OpenedSession): GuestOpened {
    const { session, share } = this.own(c, o.storedId)
    const waiting = o.pending.filter((r) => r.method === 'approval').map((r) => r.id)
    if (waiting.length > 0) this.approvals.set(o.storedId, new Set(waiting))
    else this.approvals.delete(o.storedId)
    const pending = questionsOf(o).map((r) => this.ask(o.storedId, r))
    return {
      id: o.storedId, share: share.id, title: o.title, rows: o.rows.map(rowForGuest), hasOlder: o.hasOlder, running: o.running,
      readOnly: session.promptRevision !== revisionOf(share), pending, waiting: waiting.length > 0,
      guestTools: this.noteTools(session)
    }
  }

  // ---- messages

  /** Does it, unless it was done with this key before. `run` says from when on a message may have gone out. */
  private async once<T>(c: Caller, kind: string, session: unknown, key: unknown, run: (mark: (sent: boolean) => void, hash: string, key: string) => Promise<T>): Promise<T | { status: 'queued'; remaining: number }> {
    this.own(c, session)
    if (typeof key !== 'string' || key === '' || key.length > MAX_KEY) throw new GuestError('failed')
    const now = this.now()
    for (const [k, s] of this.sent) if (now - s.at >= HOUR_MS) this.sent.delete(k)
    const id = JSON.stringify([c.guest.id, kind, session, key])
    const before = this.sent.get(id)
    if (before) return before.answer as Promise<T>
    const hash = createHash('sha256').update(id).digest('hex')
    const stored = this.d.sessions.keyed(hash)
    if (stored) {
      if (!stored.sent) throw new GuestError('failed') // as it was answered, or the app ended meanwhile
      return { status: 'queued', remaining: this.remaining(c, session) }
    }
    let maySent = false
    const answer = run((sent) => { maySent = sent }, hash, key)
    const entry = { at: now, answer }
    this.sent.set(id, entry)
    const done = () => {
      if (!maySent && this.sent.get(id) === entry) this.sent.delete(id)
    }
    answer.then(done, (e) => {
      if (isUnsent(e)) maySent = false
      done()
    })
    return answer
  }

  /** Whether the guest may write this into it now. */
  private mayWrite(c: Caller, session: unknown, text: unknown): { session: GuestSession; share: Share } {
    c.check()
    const own = this.own(c, session)
    this.needReady(own.share)
    if (own.session.promptRevision !== revisionOf(own.share)) throw new GuestError('oldConversation')
    if (typeof text !== 'string') throw new GuestError('badText')
    if (text.length > MAX_TEXT) throw new GuestError('tooBig')
    if (forbiddenText(text) !== null) throw new GuestError('badText')
    if (this.left(own.share) === 0) throw new GuestError('limit')
    return own
  }

  /** Counts the message, and gives what sends it. `not`: the status that says that it was not sent. */
  private async message(c: Caller, id: unknown, text: unknown, files: unknown, key: string, guestKey: string, steered: boolean) {
    this.mayWrite(c, id, text)
    await this.ensureOpen(c, id)
    const { session, share } = this.mayWrite(c, id, text) // again, as that can take a minute
    const body = this.withFiles(share, text as string, files)
    if (body.trim() === '' || forbiddenText(body) !== null) throw new GuestError('badText')
    // A steer goes into a turn that is at work already.
    if (!steered && !this.isAtWork(session.id) && this.atWork(c.guest.id, session.id) >= MAX_AT_WORK) throw new GuestError('busy')
    if (!steered) this.oneWaits(session.id)
    // Before it is sent: the engine cannot have recorded the turn it pays for yet.
    const recorded = this.recordedTurn(session)
    const before = recorded === undefined ? undefined : (recorded?.turn ?? null)
    const ticket: Ticket = { charge: this.d.sessions.charge(session, key), key, guestKey, at: this.now(), used: false, steered, before }
    const tickets = this.tickets.get(session.id) ?? []
    this.tickets.set(session.id, [...tickets, ticket])
    return async (send: (id: string, body: string, guest: string) => Promise<{ status: string }>, not: string): Promise<{ status: string }> => {
      try {
        const r = await send(session.id, body, share.profile)
        // A guest's message goes queued (Ruling R15), so the engine should never put it into a turn that runs. If it did,
        // it counts as a steer: it pays for the next turn only if it came too late for that one, and waits for no other.
        if (r.status === 'redirected') ticket.steered = true
        if (r.status === not) this.takeBack(session.id, ticket)
        else {
          this.stopUnless(c, session, share.id)
          this.safely(() => this.d.sessions.sent(key))
        }
        return r
      } catch (e) {
        // What may have arrived stays counted, and pays for its turn.
        if (isUnsent(e)) this.takeBack(session.id, ticket)
        throw e
      }
    }
  }

  private withFiles(share: Share, text: string, files: unknown): string {
    if (!Array.isArray(files) || files.length > MAX_FILES) throw new GuestError('failed')
    for (const f of files) {
      if (typeof f !== 'string' || !share.folder || !isUpload(share.folder.path, f)) throw new GuestError('notFound')
    }
    return files.length > 0 ? `${text}\n\n${files.join('\n')}` : text
  }

  /**
   * A guest's message goes queued (Ruling R15). The engine keeps one queued slot and merges text into it, so a message sent
   * while another waits there would share its turn: it is refused. Any message not begun waits there, while a turn runs
   * and also while none does (about to begin, or in the gap after a turn ended before the engine starts the queued one).
   * One that waits while nothing runs, long since sent, will not begin: what it paid for is given back.
   */
  private oneWaits(session: string): void {
    const running = this.d.chat.isRunning(session)
    let waiting = (this.tickets.get(session) ?? []).filter((x) => !x.steered && !x.used)
    if (!running) {
      for (const x of waiting.filter((x) => this.now() - x.at >= BEGINS_MS)) this.takeBack(session, x)
      waiting = waiting.filter((x) => this.now() - x.at < BEGINS_MS)
    }
    if (waiting.length >= 1) throw new GuestError('busy')
  }

  /**
   * An interrupt drops what waits behind the turn (test_share_chain.py): what it paid for is given back. Not what was
   * steered into the turn: that arrived.
   */
  private dropWaiting(session: string): void {
    for (const x of this.tickets.get(session) ?? []) if (!x.steered) this.takeBack(session, x)
  }

  /** It was not sent: what it paid for is given back, unless a turn began, and it may be sent again. */
  private takeBack(session: string, ticket: Ticket): void {
    if (ticket.used) return
    this.tickets.set(session, (this.tickets.get(session) ?? []).filter((t) => t !== ticket))
    try {
      this.d.sessions.refund(ticket.charge, ticket.key)
    } catch (e) {
      this.complain('a message could not be given back', e)
    }
  }

  /** Access may have ended while the message was on its way; what was stopped then did not include this. */
  private stopUnless(c: Caller, session: GuestSession, share: string): void {
    try {
      c.check()
      if (this.share(c.guest.id, share).state === 'ready') return
    } catch {
      // below
    }
    this.interrupt(session.id)
  }

  private interrupt(session: string): void {
    this.dropWaiting(session)
    void this.d.chat.interrupt(session).catch((e) => this.complain('a turn could not be stopped', e))
  }

  private left(s: Share): number {
    // Without a limit it only tells how many were used, and never runs out.
    return Math.max(isUnlimited(s.dailyLimit) ? 1 : 0, s.dailyLimit - this.d.sessions.used(s.id))
  }

  private remaining(c: Caller, session: unknown): number {
    return this.left(this.own(c, session).share)
  }

  private now(): number {
    return (this.d.now ?? Date.now)()
  }

  // ---- what happens in the conversations

  /** Others listen too. */
  private safely(f: () => void): void {
    try {
      f()
    } catch (e) {
      this.complain('a chat event was lost', e)
    }
  }

  private log(share: string, kind: SharingLogRow['kind'], detail: string): void {
    const s = this.d.shares.get(share)
    if (s) this.d.log.add({ guest: s.guestId, share, kind, detail })
  }

  private onEvent(e: ChatEvent): void {
    const own = this.d.sessions.find(e.storedId)
    if (!own) return
    if (e.type === 'message.start') this.started(own, e.payload?.turn_id)
    if (e.type === 'message.complete') this.ended(own.id)
    // The engine marks it when a turn begins with the guest's tools on offer, or one of them is called.
    if (e.type === 'message.start' || e.type === 'message.complete') this.noteTools(own)
    const tool = String(e.payload?.name ?? '')
    // A tool of the guest's is logged as it is relayed, by its own name.
    if (e.type === 'tool.start' && !tool.startsWith(GUEST_TOOL_PREFIX)) this.log(own.share, 'tool', tool)
    if (this.turns.get(own.id)?.stopped) return // what it may not say is not told either
    if (e.type === 'request.cancel' && e.payload?.method === 'approval' && e.payload.reason === 'timeout') {
      this.d.push(own.share, { type: 'waiting', session: own.id, on: this.approvals.has(own.id), unanswered: true })
    }
    const event = GUEST_EVENTS.has(e.type) ? eventForGuest(e) : null
    if (event) this.d.push(own.share, { type: 'chat', session: own.id, event })
  }

  /**
   * A turn begins. One that the engine starts by itself, as when a background job is done, is announced twice: first
   * without an id (prompt_turn.py, session_notifications.py, session_auto_continue.py at the pin); a message's turn,
   * once, with one. So one announced without an id is the engine's, and takes no message's ticket.
   */
  private started(own: GuestSession, turnId: unknown): void {
    const id = typeof turnId === 'string' && turnId !== '' ? turnId : null
    const turn = this.turns.get(own.id)
    if (turn && id !== null && (turn.id === id || (turn.open && turn.id === null))) {
      turn.id = id
      if (turn.stopped) this.interrupt(own.id)
      return
    }
    const isNext = turn !== undefined && this.now() - turn.endedAt < STEERED_MS
    const { may, key, before } = this.mayRun(own, isNext, id !== null)
    // Only a turn that a message of the guest's paid for may call the guest's tools: only then is it asked.
    const prior = turn?.engine ?? turn?.prior
    this.turns.set(own.id, { id, key, before: may && key !== null ? before : undefined, prior, open: true, stopped: !may, endedAt: 0 })
    if (!may) this.interrupt(own.id)
  }

  private ended(session: string): void {
    const turn = this.turns.get(session)
    if (!turn) return
    turn.open = false
    turn.endedAt = this.now()
  }

  /** Whether this turn may run, the guest's key of the message that pays for it, and what was recorded before that was
   * sent. One that no message paid for is counted now, and has no key; one that the engine started (`ofMessage` false)
   * takes no message's ticket. */
  private mayRun(own: GuestSession, isNext: boolean, ofMessage: boolean): { may: boolean; key: string | null; before?: string | null } {
    const waiting = this.tickets.get(own.id) ?? []
    const ticket = ofMessage ? waiting.find((x) => !x.steered || isNext) : undefined
    // A steered one went into the turn that ran, unless it came too late for that: then it pays for this one.
    const tickets = waiting.filter((x) => x !== ticket && (!x.steered || isNext))
    if (tickets.length === 0) this.tickets.delete(own.id)
    else this.tickets.set(own.id, tickets)
    if (ticket) ticket.used = true
    const key = ticket?.guestKey ?? null
    const before = ticket?.before
    try {
      const share = this.d.shares.list().find((s) => s.id === own.share)
      if (share?.state !== 'ready' || !this.d.isIn(share.guestId) || own.promptRevision !== revisionOf(share)) return { may: false, key }
      if (ticket) return { may: true, key, before }
      if (this.left(share) === 0) {
        this.log(share.id, 'limit', '')
        return { may: false, key }
      }
      this.d.sessions.charge(own)
      this.d.push(share.id, { type: 'changed' })
      return { may: true, key }
    } catch (e) {
      this.complain('a turn that cannot be counted is stopped', e)
      return { may: false, key }
    }
  }

  private ask(session: string, r: ServerRequest): GuestQuestion {
    const question = questionForGuest(r)
    this.questions.set(r.id, { session, question })
    return question
  }

  private onQuestion(session: string, r: ServerRequest): void {
    const own = this.d.sessions.find(session)
    if (this.turns.get(session)?.stopped) return
    if (own && r.method === 'clarify') this.d.push(own.share, { type: 'question', session, question: this.ask(session, r) })
  }

  private onRequest(session: string, r: ServerRequest): void {
    const own = this.d.sessions.find(session)
    if (!own || r.method !== 'approval') return
    this.log(own.share, 'approval', '')
    const open = this.approvals.get(session) ?? new Set<string>()
    this.approvals.set(session, open.add(r.id))
    if (open.size === 1) this.d.push(own.share, { type: 'waiting', session, on: true })
  }

  private onSettled(session: string, id: string): void {
    const own = this.d.sessions.find(session)
    if (this.questions.delete(id) && own) {
      this.d.push(own.share, { type: 'chat', session, event: { type: 'request.cancel', payload: { id } } })
    }
    const open = this.approvals.get(session)
    if (!open?.delete(id) || open.size > 0) return
    this.approvals.delete(session)
    if (own) this.d.push(own.share, { type: 'waiting', session, on: false })
  }
}
