import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import {
  AUTOMATIC_SOURCES,
  type ChatStatus,
  type OlderPage,
  type OpenedSession,
  type ServerRequest,
  type SessionListItem,
  type SessionPatch,
  type SessionsPage,
  type SessionsQuery,
  type StoredRow,
  type ChatUsage,
  type ContextBreakdownData,
  type SlashCommandInfo,
  type SlashResult,
  SECRET_METHODS,
  SESSION_ID,
  MAX_ATTACHED_BYTES
} from '../../shared/chat'
import { ATTACH_TIMEOUT_MS } from '../../shared/remote'
import { SLASH_TIMEOUT_MS, num, toCommands, toDispatch, toUsage } from './slash'
import { readFile, stat } from 'node:fs/promises'
import type { ChatRequestInfo, InboxItem } from '../../shared/inbox'
import { dataUrl, dropStaged, goneError, goneFrom, holdStaged, markSent, noRoom, originalName } from './staging'
import { withMediaNote } from '../../shared/media'
import { stripNotes } from '../../shared/projects'
import { EngineHttpError, type EngineHttp } from '../engine-api/http'
import { rowOrigin, wentOn, type LineageRow } from '../session-lineage'
import { readSessionList, retryStoreOpen, sessionListError, type RetryOptions } from '../engine-api/session-store'
import type { WakeResult } from '../inbox/report-waker'
import type { InboxStore } from '../inbox/store'
import type { ProjectsService } from '../projects/service'
import { RpcError, SocketClosedError, type ChatEvent as WireEvent, type ChatSocketStatus } from './socket'
import { LocalizedError, decodeError, encodeError } from '../../shared/i18n/errors'
import { join } from 'node:path'
import { tMain } from '../i18n'
import { currentEngine } from '../engine/current'
import { SHARE_PROFILE } from '../../shared/sharing'
import { showsAll } from './guest-kinds'
import { askedParts, cutParts, hidesSome, visible } from '../../shared/asked'

export const CHAT_UNAVAILABLE = encodeError('chat.unavailable')
const NOT_OPEN = encodeError('chat.notOpen')
/** chatError's message for a session the server no longer has (HTTP 404 / RpcError 4007). */
export const NOT_FOUND = encodeError('chat.sessionNotFound')
const READ_ONLY = encodeError('chat.readOnly')
const NOT_ACTIVE = encodeError('chat.notActive')

export const PAGE = 200
const LIST_LIMIT = 50
const READY_TIMEOUT_MS = 10_000
/** session.resume builds the agent: on a cold profile that can take a long time. */
const RESUME_TIMEOUT_MS = 90_000
/** Session-less broadcasts (params.session_id '') that carry the runtime id in payload.session_id. */
const BROADCAST = new Set(['approval.cancelled', 'session.reclaimed'])
const AUTOMATIC = new Set<string>(AUTOMATIC_SOURCES)
/** How long a conversation opened for its report waits for the turn to start (the engine looks every 5 s). */
const WAKE_KEEP_MS = 2 * 60_000
/** The engine takes a profile's name in any case. */
const canonical = (profile: string): string => profile.trim().toLowerCase()
const isShare = (profile: unknown): profile is string => typeof profile === 'string' && SHARE_PROFILE.test(canonical(profile))

/** `guest` is the share that the caller speaks for, nothing for the owner: does this profile's conversation belong to that one? */
const belongs = (profile: string, guest: string | undefined): boolean =>
  isShare(profile) ? typeof guest === 'string' && canonical(guest) === canonical(profile) : guest === undefined

/** A guest's approval as everyone gets it: allowed once, or refused; its texts visible, what it allows in `asked`, whose it is in `guest`. */
function narrowed(r: ServerRequest, guest: InboxItem['guest'] | null): ServerRequest {
  const p = r.params ?? {}
  const asked = askedParts(p)
  const hidden = !showsAll(p) || hidesSome(asked)
  // With these kinds the engine takes `once` as "until the sandbox is switched off".
  const lasts = p.kind === 'access' || p.kind === 'network'
  const texts = Object.fromEntries(Object.entries(p).map(([k, v]) => [k, typeof v === 'string' && SHOWN.has(k) ? visible(v) : v]))
  return { ...r, params: { ...texts, asked, guest: guest ? { name: guest.name, bot: guest.bot } : undefined, hidden, ...(lasts ? { refuseOnly: true } : {}), choices: hidden || lasts ? ['deny'] : ['once', 'deny'], allow_session: false, allow_permanent: false } }
}

/** Params of an approval that some surface shows. */
const SHOWN = new Set(['tool_name', 'command', 'description', 'path', 'host', 'label', 'risk'])

/** A guest's approval in the inbox: what is cut there cannot be allowed there. */
function guestRequestInfo(r: ServerRequest): ChatRequestInfo {
  const shown = cutParts(r.params.asked)
  return { method: 'approval', choices: shown.cut ? ['deny'] : r.params.choices, ...shown, ...(r.params.hidden ? { hidden: true } : {}), ...(r.params.refuseOnly ? { refuseOnly: true } : {}) }
}

/** What inbox needs to answer a request inline. Field names follow ClarifyCard (`qid`/`id`, `question`, `choices`). */
function requestInfo(r: ServerRequest): ChatRequestInfo {
  const p = r.params ?? {}
  if (r.method === 'clarify') {
    const raw: any[] = Array.isArray(p.questions) ? p.questions : p.question ? [p] : []
    return {
      method: 'clarify',
      questions: raw.map((q, i) => ({
        id: String(q?.qid ?? q?.id ?? `q${i + 1}`),
        question: String(q?.question ?? ''),
        options: Array.isArray(q?.choices) ? q.choices.map((c: unknown) => ({ label: String(c) })) : [],
        multiSelect: q?.multiSelect === true || q?.multi_select === true
      }))
    }
  }
  return { method: 'approval', ...(Array.isArray(p.choices) && p.choices.length ? { choices: p.choices.map(String) } : {}) }
}

const BACKGROUND_INBOX = new Set(['approval', 'clarify'])
const DECLINE_IN_BACKGROUND = SECRET_METHODS
/** Server requests the app shows (everything else is answered at once). */
const HANDLED = new Set(['approval', 'clarify', ...SECRET_METHODS])
/** Desktop window bridges (tui_gateway/contracts/server_requests.py): we have no such window. */
// The media note goes with a session's first message: a title or preview made from that message must not show it.
const notelessPreview = (p: unknown): string | null => (typeof p === 'string' ? stripNotes(p, true) : null)

const WINDOW_BRIDGE = (m: string) => m.startsWith('preview.') || m === 'terminal.read' || m === 'window.read' || m.startsWith('tour')
/** One-value prompts (vault unlock, 2FA code, login …): declined with an empty value. */
const VALUE_PROMPT = (m: string) => m.startsWith('vault.') || /prompt|code|login/.test(m)
const asksChoice = (p: any): boolean =>
  !!p && typeof p === 'object' && (Array.isArray(p.choices) || Array.isArray(p.options) || Array.isArray(p.card?.options))

/** The parts of ChatSocket the service uses. Emits 'event', 'request', 'status', 'reconnected'. */
export interface ChatSocketLike extends EventEmitter {
  call(method: string, params: object, timeoutMs?: number): Promise<any>
  reply(id: string, result: object): void
  replyError(id: string, code: number, message: string): void
  whenReady(timeoutMs?: number): Promise<void>
}

export interface ChatServiceOptions {
  readyTimeoutMs?: number
  /**
   * Is the user looking at the app right now (some window visible, not minimized, focused)?
   * When so, approval/clarify requests of OPEN sessions are notified as seen: only a phone that is always told hears of them.
   * Default: always attentive.
   */
  isRendererAttentive?: () => boolean
  /** Tell the engine once per session that this surface shows images and videos (shared/media.ts). Default: on. */
  mediaNote?: boolean
  /** The wait between retries of a sessions-store 503 (tests). Default: setTimeout. */
  storeRetrySleep?: (ms: number) => Promise<void>
  /** A profile's home folder (a share's session works in its empty `engine-cwd`). Default: the app's engine. */
  profileDir?: (profile: string) => string
  /** Whose a share is. A profile that looks like a share's gets a share's rules also when this says null. */
  share?: (profile: string) => { guestId?: string; guestName: string; botName: string } | null
}

type Http = Pick<EngineHttp, 'get' | 'send'>
type Store = Pick<InboxStore, 'upsertExternal' | 'resolve' | 'items'>

/** A turn that has not begun this long after its message will not. */
const BEGIN_MS = 120_000

interface Rec {
  /** The stored id the renderer knows (stable for the record's life). */
  key: string
  /** The stored id on the server; differs from `key` only for a temporary session re-created after a reconnect. */
  serverId: string
  profile: string
  title: string | null
  runtime?: string
  /** Open in the renderer (chatOpen ... chatClose). */
  open: boolean
  running: boolean
  readOnly: false | 'elsewhere' | 'automatic'
  lastSeq?: number
  /** Created here and never submitted: no DB row yet. */
  temp: boolean
  /** The media note (shared/media.ts) went out with a message of this session since the app opened it. */
  mediaNoted?: boolean
  /** A guest's message is on its way to the engine. */
  submitting?: boolean
  /** When a message went to the engine whose turn has not begun yet (it may prepare for seconds): that is work too. */
  handedAt?: number
  /** A message was handed to the engine, which may or may not have got it. */
  tried?: boolean
  /** Opened for a report (`wake`): kept until the turn that it starts has ended. */
  waking?: boolean
}

interface Pending {
  storedId: string
  profile: string
  req: ServerRequest
  inboxKey?: string
  /** A guest's approval (`narrowed`). */
  narrowed: boolean
}

interface SessionRowDto extends LineageRow {
  session_id?: string
  title?: string | null
  preview?: string | null
  snippet?: string | null
  last_active?: number | null
  /** A single session's own row has this instead of `last_active`. */
  last_activity_at?: number | null
  archived?: unknown
  profile?: string | null
  _lineage_ids?: unknown
  _lineage_root_id?: unknown
  lineage_root?: unknown
  pinned?: unknown
  started_at?: number | null
  ended_at?: number | null
}

/** All ids of the row's compression chain (the row's own id included); undefined when it has no chain. */
function lineageOf(x: SessionRowDto, id: string): string[] | undefined {
  const ids = new Set<string>([id])
  if (Array.isArray(x._lineage_ids)) for (const v of x._lineage_ids) if (typeof v === 'string' && v) ids.add(v)
  for (const v of [x._lineage_root_id, x.lineage_root]) if (typeof v === 'string' && v) ids.add(v)
  return ids.size > 1 ? [...ids] : undefined
}

const originOf = (x: SessionRowDto): Pick<SessionListItem, 'origin'> => {
  const origin = rowOrigin(x) === undefined ? 'unknown' : rowOrigin(x)
  return origin ? { origin } : {}
}

function sessionEditError(e: unknown): Error {
  if (e instanceof EngineHttpError) {
    if (e.status === 404) return new Error(NOT_FOUND)
    if (e.status === 409) return new LocalizedError('chat.sessionChanged')
    return new LocalizedError('chat.engineHttp', { status: e.status })
  }
  return chatError(e)
}

const reasonOf = (e: RpcError): string | undefined => {
  const d = e.data as { reason?: unknown } | undefined
  return typeof d?.reason === 'string' ? d.reason : undefined
}

/** Any chat failure as a short Hungarian message for the renderer. */
export function chatError(e: unknown): Error {
  if (e instanceof SocketClosedError) return new Error(CHAT_UNAVAILABLE)
  if (e instanceof RpcError) {
    switch (e.code) {
      case -32000:
      case -32001:
        return new Error(CHAT_UNAVAILABLE)
      case 4007:
        return new Error(NOT_FOUND)
      case 4009:
        return new LocalizedError('chat.sessionSettling')
      case 4130:
        return new LocalizedError('chat.transcriptTooLarge')
      case 4090: {
        const r = reasonOf(e)
        if (r === 'MAX_CONCURRENT_SESSIONS') return new LocalizedError('chat.tooManySessions')
        if (r === 'SESSION_COORDINATION_UNAVAILABLE') return new LocalizedError('chat.coordinationUnavailable')
        if (r === 'SESSION_NOT_OWNED') return new LocalizedError('chat.sessionNotOwned')
        // SESSION_OWNER_BUSY / SESSION_OWNER_UNCONFIRMED and any new reason: the server's own
        // message says what happened and what to do (tui_gateway/methods_prompt.py).
        return new Error(e.message)
      }
      default:
        return new LocalizedError('chat.engineRpc', { code: e.code, message: e.message })
    }
  }
  if (e instanceof EngineHttpError) return (e.status === 404 ? new Error(NOT_FOUND) : new LocalizedError('chat.engineStatus', { status: e.status }))
  return e instanceof Error ? e : new Error(String(e))
}

/** `notSent` on the error: the message surely did not arrive. */
const unsent = (e: unknown): unknown => (e instanceof Error ? Object.assign(e, { notSent: true }) : e)

/** The composer hears it too, which gets only the text of an error. */
function mayBeSent(e: Error): Error {
  const known = decodeError(e)
  return known ? new LocalizedError(known.code, { ...known.params, mayBeSent: 1 }) : e
}

/** The engine answered, and it was no. Nisso's own codes are for calls that got no answer. */
const refused = (e: unknown): boolean => e instanceof RpcError && e.code !== -32000 && e.code !== -32001 && !isUnconfirmed(e)
/** The engine handed the message on, and does not know whether it was taken. */
const isUnconfirmed = (e: RpcError): boolean => reasonOf(e) === 'SESSION_OWNER_UNCONFIRMED'
/** It said no before anything was done: its 4xxx, "reconnect" and "not saved". Not where something broke inside. */
const isCertain = (e: unknown): boolean => e instanceof RpcError && !isUnconfirmed(e) && ((e.code >= 4000 && e.code < 5000) || [5035, 5070, 5071, 5072].includes(e.code))

/** One legacy `open_requests` entry: `{id:'srq-…', method, params}`. Entries without a string id are skipped. */
const toRequest = (x: any): ServerRequest | null => {
  if (typeof x?.id !== 'string' || !x.id) {
    console.warn('[chat] ignoring an open_requests entry without a string id')
    return null
  }
  return { id: x.id, method: String(x.method ?? ''), params: x.params ?? {} }
}

/**
 * Chat sessions over the shared ChatSocket. Holds the runtime <-> stored id mapping (the renderer
 * only ever sees stored ids), re-resumes sessions after a reconnect, and turns approval/clarify
 * requests into inbox items when their session is not open in the renderer, or is open but nobody
 * is looking (isRendererAttentive). Electron-free.
 *
 * A share's conversation (SHARE_PROFILE) is a guest's: only the guest writes into it, and only the owner answers its
 * approvals, once at a time. Its record stays after the last viewer left, as long as the engine runs the conversation:
 * a background job may start a turn at any time, and its approval must reach the owner.
 *
 * Emits: 'event'(ChatEvent), 'request'(storedId, ServerRequest), 'guestRequest'(storedId, ServerRequest): a question
 * that only the guest is asked, 'settled'(storedId, requestId): that request was answered or dropped, 'status'(ChatStatus).
 */
export class ChatService extends EventEmitter {
  private socket: ChatSocketLike | null = null
  private notify: (items: InboxItem[], seen: boolean) => void = () => {}
  private readonly records = new Map<string, Rec>()

  /** 29: how many stored sessions have a turn running (the update restart asks first while any does). */
  runningTurns(): number {
    let n = 0
    for (const rec of this.records.values()) if (this.atWork(rec)) n++
    return n
  }
  private atWork(rec: Rec): boolean {
    return rec.running || (rec.handedAt !== undefined && Date.now() - rec.handedAt < BEGIN_MS)
  }
  /** Whether a turn of this one runs. */
  isRunning(storedId: string): boolean {
    return this.records.get(storedId)?.running === true
  }

  private readonly byRuntime = new Map<string, string>()
  private readonly pending = new Map<string, Pending>()
  /** Whether a guest's conversation may be gone on with; one that may not is only read. */
  guestGoesOn: ((storedId: string) => boolean) | null = null
  /** The owner's projects, told of a conversation made in one, and of the new id of one that the engine made again. */
  projects: Pick<ProjectsService, 'made' | 'sessionRenewed'> | null = null
  /** In-flight open() per stored id: concurrent opens (React StrictMode) share one resume. */
  private readonly opening = new Map<string, Promise<OpenedSession>>()
  /** Viewers per stored session and client ('desktop' | 'device:<id>'); only the last viewer leaving closes it. */
  private readonly openCounts = new Map<string, Map<string, number>>()
  private current: ChatStatus = 'off'
  private resync: Promise<unknown> | null = null
  /** The part of `resync` that concerns the owner's conversations, which do not wait for the guests'. */
  private ownResync: Promise<unknown> | null = null
  /** Unknown server-request methods already logged (one console.info each). */
  private readonly loggedUnknown = new Set<string>()
  private readonly socketHandlers = {
    event: (e: WireEvent) => this.onEvent(e),
    request: (r: ServerRequest) => this.onRequest(r),
    status: (s: ChatSocketStatus) => this.setStatus(s),
    reconnected: () => {
      let ownDone!: () => void
      this.ownResync = new Promise<void>((r) => (ownDone = r))
      const p = this.resumeAll(ownDone).catch((e) => console.error('[chat] resume after reconnect failed', e))
      this.resync = p.finally(() => {
        ownDone()
        if (this.resync === p) this.resync = null
      })
    }
  }

  private readonly readyTimeoutMs: number

  private readonly mediaNote: boolean
  private readonly profileDir: (profile: string) => string
  private readonly storeRetry: RetryOptions
  private readonly isRendererAttentive: () => boolean
  private readonly share: ChatServiceOptions['share']

  constructor(
    private readonly http: Http,
    private readonly store: Store,
    opts: ChatServiceOptions = {}
  ) {
    super()
    this.readyTimeoutMs = opts.readyTimeoutMs ?? READY_TIMEOUT_MS
    this.isRendererAttentive = opts.isRendererAttentive ?? (() => true)
    this.mediaNote = opts.mediaNote ?? true
    this.storeRetry = opts.storeRetrySleep ? { sleep: opts.storeRetrySleep } : {}
    this.profileDir = opts.profileDir ?? ((p) => currentEngine().profileDir(p))
    this.share = opts.share
  }

  // ---- lifecycle (background wiring) ----

  /** Binds a fresh socket (signed in). Call before socket.start() so no frame is missed. `seen`: somebody has the conversation in front of them. */
  attach(socket: ChatSocketLike, notify: (items: InboxItem[], seen: boolean) => void): void {
    if (this.socket) this.detach()
    this.socket = socket
    this.notify = notify
    for (const [ev, fn] of Object.entries(this.socketHandlers)) socket.on(ev, fn)
    // Requests from a previous run died with its socket.
    for (const i of this.store.items()) if (i.key.startsWith('chat:')) this.store.resolve(i.key)
  }

  /** The socket is gone (signed out): forget every runtime mapping and open request. */
  detach(): void {
    const s = this.socket
    this.socket = null
    this.notify = () => {}
    if (s) for (const [ev, fn] of Object.entries(this.socketHandlers)) s.off(ev, fn)
    for (const id of [...this.pending.keys()]) this.dropPending(id)
    this.opening.clear()
    this.openCounts.clear()
    this.records.clear()
    this.byRuntime.clear()
    this.resync = null
    this.ownResync = null
    this.setStatus('off')
  }

  status(): ChatStatus {
    return this.current
  }

  // ---- calls (IPC) ----

  /**
   * The renderer went away (window closed, reload, crash): nothing is open any more. Idle sessions
   * are released; running ones keep their mapping so their requests become inbox items.
   */
  rendererGone(): void {
    this.clientGone('desktop')
  }

  /** Clients whose window is closed while its conversations go on (the edge chat): nobody looks at those. */
  private away = new Set<string>()

  setAway(client: string, away: boolean): void {
    if (away) this.away.add(client)
    else this.away.delete(client)
  }

  /** Some client shows the conversation in a window that is open. */
  private shown(rec: Rec): boolean {
    const clients = [...(this.openCounts.get(rec.key)?.keys() ?? [])]
    return rec.open && !(clients.length > 0 && clients.every((c) => this.away.has(c)))
  }

  /** A client went away (desktop reload, phone disconnect): drop its views; sessions nobody else views close. */
  clientGone(client: string): void {
    for (const [id, m] of [...this.openCounts]) {
      m.delete(client)
      if (m.size === 0) this.openCounts.delete(id)
    }
    for (const rec of [...this.records.values()]) {
      if (this.openTotal(rec.key) > 0) continue
      rec.open = false
      if (!rec.running && !this.keeps(rec)) this.release(rec)
    }
  }

  private openTotal(storedId: string): number {
    let n = 0
    for (const c of this.openCounts.get(storedId)?.values() ?? []) n += c
    return n
  }

  private addOpen(storedId: string, client: string): void {
    const m = this.openCounts.get(storedId) ?? new Map<string, number>()
    m.set(client, (m.get(client) ?? 0) + 1)
    this.openCounts.set(storedId, m)
  }

  /** Remove one view of `client`; true when no client views the session any more. */
  private dropOpen(storedId: string, client: string): boolean {
    const m = this.openCounts.get(storedId)
    if (m) {
      const left = (m.get(client) ?? 0) - 1
      if (left > 0) m.set(client, left)
      else m.delete(client)
      if (m.size === 0) this.openCounts.delete(storedId)
    }
    return this.openTotal(storedId) === 0
  }

  /** `o.guest`: the share whose guest opens it. The owner gets a guest's conversation read-only, without its questions.
   * `o.read`: only its rows; the engine does not go on with it. */
  open(storedId: string, profile = 'default', client = 'desktop', o: { guest?: string; read?: boolean } = {}): Promise<OpenedSession> {
    this.addOpen(storedId, client)
    let p = this.opening.get(storedId)
    if (!p) {
      const created: Promise<OpenedSession> = this.doOpen(storedId, profile, o.read === true).finally(() => {
        if (this.opening.get(storedId) === created) this.opening.delete(storedId)
      })
      this.opening.set(storedId, created)
      p = created
    }
    const view = p.then((s) => {
      if (o.guest === undefined) return isShare(s.profile) ? { ...s, readOnly: 'guest' as const, pending: s.pending.filter((r) => r.method === 'approval') } : s
      if (!belongs(s.profile, o.guest)) throw new LocalizedError('sharing.guestChat')
      return s
    })
    // a failed open never became a viewer: roll back this caller's count
    view.catch(() => {
      if (this.dropOpen(storedId, client)) this.closeRec(storedId)
    })
    return view
  }

  /** The record is live on the current socket (its runtime id still routes to it). */
  private mapped(rec: Rec): boolean {
    return !!rec.runtime && this.byRuntime.get(rec.runtime) === rec.key && this.records.get(rec.key) === rec
  }

  private async doOpen(storedId: string, profile: string, readOnly: boolean): Promise<OpenedSession> {
    const existing = this.records.get(storedId)
    if (existing?.temp && this.mapped(existing)) {
      existing.open = true
      return this.snapshot(existing, [], false)
    }
    // The transcript does not depend on the resume: fetch it at once, in parallel (cold profiles
    // take long to resume). Its failure is reported below, never as an unhandled rejection.
    const serverId = existing?.serverId ?? storedId
    const pageP = this.page({ serverId, profile }, 0)
    pageP.catch(() => {})
    let meta: SessionRowDto
    try {
      meta = await retryStoreOpen(() => this.http.get<SessionRowDto>(`/api/sessions/${encodeURIComponent(storedId)}`, { profile }), this.storeRetry)
    } catch (e) {
      throw chatError(e)
    }
    const automatic = AUTOMATIC.has(String(meta?.source ?? ''))
    const rec: Rec = existing ?? {
      key: storedId,
      serverId: storedId,
      profile,
      title: null,
      open: true,
      running: false,
      readOnly: false,
      temp: false
    }
    rec.open = true
    // Whatever the caller calls it, a guest's conversation stays one.
    if (isShare(meta?.profile)) rec.profile = String(meta.profile)
    else if (!isShare(rec.profile)) rec.profile = profile
    rec.title = notelessPreview(meta?.title) ?? rec.title
    const read = readOnly || !this.goesOn(rec)
    if (automatic || (read && !this.mapped(rec))) rec.readOnly = 'automatic'
    if (!automatic && !read && !this.mapped(rec)) {
      const sock = await this.ready()
      try {
        const res = await sock.call('session.resume', { session_id: rec.serverId, profile, omit_messages: true }, RESUME_TIMEOUT_MS)
        this.records.set(storedId, rec)
        this.bind(rec, String(res.session_id))
        rec.running = !!res?.running
        this.raiseOpen(rec, res?.open_requests)
      } catch (e) {
        // A kanban worker session: show its transcript like any automatic run.
        if (e instanceof RpcError && e.code === 4132) rec.readOnly = 'automatic'
        else throw chatError(e)
      }
    }
    this.records.set(storedId, rec)
    const page = await pageP
    return this.snapshot(rec, page.rows, page.hasOlder)
  }

  /**
   * Opens a conversation in the engine that nobody views, so that it takes the report waiting for it (ReportWaker) and
   * goes on. Its approvals reach the inbox like those of any closed conversation.
   */
  async wake(storedId: string, profile: string): Promise<WakeResult> {
    if (isShare(profile) || isShare(this.records.get(storedId)?.profile)) return 'no'
    if (this.opening.has(storedId)) return 'busy'
    const known = this.records.get(storedId)
    if (known && this.mapped(known)) return known.running || known.waking ? 'busy' : 'woken'
    const sock = await this.ready()
    const meta = await retryStoreOpen(() => this.http.get<SessionRowDto>(`/api/sessions/${encodeURIComponent(storedId)}`, { profile }), this.storeRetry)
    if (AUTOMATIC.has(String(meta?.source ?? ''))) return 'no'
    const res = await sock.call('session.resume', { session_id: storedId, profile, omit_messages: true }, RESUME_TIMEOUT_MS)
    const runtime = String(res.session_id)
    // Opened meanwhile, or open under an earlier id of the same conversation: that record goes on hearing of it.
    if (this.socket !== sock || this.opening.has(storedId) || this.records.has(storedId) || this.byRuntime.has(runtime)) return 'woken'
    const rec: Rec = {
      key: storedId, serverId: storedId, profile, title: notelessPreview(meta?.title), open: false,
      running: !!res?.running, readOnly: false, temp: false, waking: true
    }
    this.records.set(storedId, rec)
    this.bind(rec, runtime)
    this.raiseOpen(rec, res?.open_requests)
    const timer = setTimeout(() => {
      if (!rec.waking || rec.running) return
      rec.waking = false
      if (!rec.open && this.records.get(storedId) === rec) this.release(rec)
    }, WAKE_KEEP_MS)
    timer.unref?.()
    return 'woken'
  }

  async older(storedId: string, beforeOffset: number): Promise<OlderPage> {
    const rec = this.records.get(storedId)
    if (!rec) throw new Error(NOT_OPEN)
    return this.page(rec, Math.max(0, Math.floor(Number(beforeOffset) || 0)))
  }

  /** Every `session.create` goes through here. A share never works in a folder the caller picked: the engine would read AGENTS.md and the like from there. */
  private createParams(profile: string, o: { title?: string; model?: string; cwd?: string }): Record<string, unknown> {
    const cwd = isShare(profile) ? join(this.profileDir(profile), 'engine-cwd') : o.cwd
    return { profile, ...(o.title ? { title: o.title } : {}), ...(o.model ? { model: o.model } : {}), ...(cwd ? { cwd } : {}), idempotency_key: randomUUID() }
  }

  async create(profile = 'default', title?: string, model?: string, cwd?: string, client = 'desktop', o: { guest?: string; projectId?: string } = {}): Promise<OpenedSession> {
    if (!belongs(profile, o.guest)) throw new LocalizedError('sharing.guestChat')
    const sock = await this.ready()
    let res: any
    try {
      res = await sock.call('session.create', this.createParams(profile, { title, model, cwd }))
    } catch (e) {
      throw chatError(e)
    }
    const storedId = String(res.stored_session_id)
    const rec: Rec = {
      key: storedId,
      serverId: storedId,
      profile,
      title: title ?? null,
      open: true,
      running: false,
      readOnly: false,
      temp: true
    }
    this.records.set(storedId, rec)
    this.addOpen(storedId, client) // the creator is the first viewer
    this.bind(rec, String(res.session_id))
    if (o.projectId) this.projects?.made({ kind: 'session', key: `${profile}/${storedId}` }, o.projectId)
    return this.snapshot(rec, [], false)
  }

  /** `{status:'readonly'}` when another process owns the session (a 'readonly' event goes out too).
   * `o.queued`: never into a turn that runs; it waits for it. */
  async submit(storedId: string, text: string, attachments?: string[], o: { guest?: string; queued?: boolean } = {}): Promise<{ status: string }> {
    const files = Array.isArray(attachments) ? attachments.filter((a): a is string => typeof a === 'string' && a !== '') : []
    if (!files.length) return this.submitWith(storedId, text, files, o)
    const release = holdStaged(files)
    try {
      const gone = await goneFrom(files)
      if (gone.length) throw unsent(goneError(gone))
      return await this.submitWith(storedId, text, files, o)
    } finally {
      await release()
    }
  }

  private async submitWith(storedId: string, text: string, files: string[], o: { guest?: string; queued?: boolean }): Promise<{ status: string }> {
    const { rec, sock } = await this.writable(storedId, o.guest)
    let isOut = false
    let unmark = (): void => undefined
    /** The engine has its own copy of these; else it works with the file where it is. */
    const copied: string[] = []
    try {
      let body = String(text)
      if (files.length) {
        // prompt.submit has no attachments param: each staged file is attached to the session and its `@file:` ref goes into the text.
        const refs: string[] = []
        for (const path of files) {
          const a = await this.attachFile(sock, rec.runtime!, path)
          if (typeof a?.ref_text === 'string' && a.ref_text) refs.push(a.ref_text)
          if (a?.uploaded === true) copied.push(path)
        }
        body = [body, ...refs].filter((x) => x !== '').join('\n')
      }
      // Once per session: the engine is told this surface shows images and videos (a slash command goes as typed).
      const noted = this.mediaNote && !rec.mediaNoted && !body.trimStart().startsWith('/')
      if (noted) body = withMediaNote(body)
      rec.submitting = !!o.guest // the guest may leave before the answer
      rec.tried = isOut = true
      if (!rec.running) rec.handedAt = Date.now()
      unmark = markSent(files)
      // A guest's message is never put into a turn that runs (the engine's default busy mode): it waits for it, and gets a
      // turn of its own, which the host ties to the message (Ruling R15).
      const r = await sock.call('prompt.submit', { session_id: rec.runtime, text: body, ...(o.guest || o.queued ? { queued: true } : {}) })
      rec.temp = false
      if (r?.status !== undefined && r.status !== 'streaming') this.notBegun(rec)
      if (noted) rec.mediaNoted = true
      // Not before: a message that did not go is sent again, with the same files.
      await Promise.all(copied.map(dropStaged))
      // Queued in the gateway owner's FIFO: the reply runs there, nothing streams here.
      if (r?.status === 'queued' && r?.forwarded === true) this.emitEvent(rec.key, 'forwarded', {})
      return { status: String(r?.status ?? 'streaming') }
    } catch (e) {
      this.notBegun(rec)
      if (isCertain(e)) unmark()
      if (e instanceof RpcError && e.code === 4090 && reasonOf(e) === 'SESSION_NOT_OWNED') {
        rec.readOnly = 'elsewhere'
        this.emitEvent(rec.key, 'readonly', { readOnly: 'elsewhere' })
        return { status: 'readonly' }
      }
      throw isOut && !refused(e) ? mayBeSent(chatError(e)) : unsent(chatError(e))
    } finally {
      if (rec.submitting) {
        rec.submitting = false
        // Not even begun, and nobody is left.
        if (rec.temp && !rec.open && this.records.get(rec.key) === rec) this.release(rec)
      }
    }
  }

  /** No turn comes of the message that was handed over. */
  private notBegun(rec: Rec): void {
    if (rec.handedAt === undefined) return
    rec.handedAt = undefined
    if (!rec.open && !rec.running && !rec.submitting && !this.keeps(rec) && this.records.get(rec.key) === rec) this.release(rec)
  }

  private async attachFile(sock: ChatSocketLike, runtime: string, path: string): Promise<any> {
    const name = originalName(path) || 'attachment'
    try {
      return await sock.call('file.attach', { session_id: runtime, path, name }, ATTACH_TIMEOUT_MS)
    } catch (e) {
      if (!(e instanceof RpcError)) throw e
      const s = await stat(path).catch(() => null)
      if (!s) throw goneError([path])
      if (s.size > MAX_ATTACHED_BYTES) {
        const why = `${e.message} ${reasonOf(e)}`
        if (/no space|storage_unavailable/i.test(why)) throw noRoom(s.size)
        // What the two kinds of engine say of a path that they cannot see.
        if (/not found on gateway|invalid_params/i.test(why)) throw new LocalizedError('chat.fileNotThere', { mb: MAX_ATTACHED_BYTES / 1024 / 1024 })
        throw e
      }
      // The gateway cannot see this machine's file (remote gateway): send the bytes instead.
      const bytes = await readFile(path).catch(() => null)
      if (!bytes) throw e
      return sock.call('file.attach', { session_id: runtime, data_url: dataUrl(bytes, name), name })
    }
  }

  /**
   * Mid-turn message: `session.steer` hands the text to the running turn (it reads it after the current
   * tool batch; a steer left over at turn end becomes the next user turn). `{status:'queued'}` = accepted,
   * `{status:'rejected'}` = no turn is running any more, so send it as a normal prompt.
   */
  async steer(storedId: string, text: string, o: { guest?: string } = {}): Promise<{ status: string }> {
    const { rec, sock } = await this.writable(storedId, o.guest)
    try {
      const r = await sock.call('session.steer', { session_id: rec.runtime, text: String(text) })
      return { status: r?.status === 'rejected' ? 'rejected' : 'queued' }
    } catch (e) {
      throw refused(e) ? unsent(chatError(e)) : chatError(e)
    }
  }

  /** The record that the caller may write into now. */
  private async writable(storedId: string, guest?: string): Promise<{ rec: Rec; sock: ChatSocketLike }> {
    try {
      const rec = this.records.get(storedId)
      if (!rec) throw new Error(NOT_OPEN)
      this.assertWriter(rec, guest)
      if (rec.readOnly) throw new Error(READ_ONLY)
      const sock = await this.ready()
      await this.settled(rec)
      if (!rec.runtime || this.records.get(storedId) !== rec) throw new Error(NOT_OPEN)
      return { rec, sock }
    } catch (e) {
      throw unsent(e)
    }
  }

  /** A bot's avatar (profile `assets/avatar.*`) as a data URL; null when it has none. */
  async avatar(profile: string): Promise<string | null> {
    const sock = await this.ready()
    try {
      const r = await sock.call('profiles.get_asset', { name: profile, asset: 'avatar' })
      return r?.found === true && typeof r.data === 'string' ? r.data : null
    } catch (e) {
      throw chatError(e)
    }
  }

  /** Stores (data URL: PNG/JPEG/WebP, max 2MB) or, with null, removes a bot's avatar. */
  async setAvatar(profile: string, dataUrl: string | null): Promise<void> {
    const sock = await this.ready()
    try {
      await sock.call('profiles.set_asset', dataUrl ? { name: profile, asset: 'avatar', data: dataUrl } : { name: profile, asset: 'avatar', clear: true })
    } catch (e) {
      throw chatError(e)
    }
  }

  /** `{status:'not_interrupted'}` when no turn was running. */
  async interrupt(storedId: string): Promise<{ status: string }> {
    const rec = this.records.get(storedId)
    if (!rec) throw new Error(NOT_OPEN)
    const sock = await this.ready()
    await this.settled(rec)
    if (!rec.runtime) throw new Error(NOT_OPEN)
    try {
      const r = await sock.call('session.interrupt', { session_id: rec.runtime })
      return { status: String(r?.status ?? 'interrupted') }
    } catch (e) {
      throw chatError(e)
    }
  }

  /** Stops every running turn of a bot, also those of conversations that are not open here. */
  async interruptProfile(profile: string): Promise<void> {
    const sock = await this.ready()
    await this.resync
    const list = await sock.call('session.active_list', {})
    const rows: { id?: unknown; session_key?: unknown; status?: unknown }[] = Array.isArray(list?.sessions) ? list.sessions : []
    const isOurs = async (runtime: string, storedId: string): Promise<boolean> => {
      const rec = this.records.get(this.byRuntime.get(runtime) ?? '')
      if (rec) return rec.profile === profile
      try {
        await this.http.get(`/api/sessions/${encodeURIComponent(storedId)}`, { profile })
        return true
      } catch (e) {
        if (e instanceof EngineHttpError && e.status === 404) return false
        throw e
      }
    }
    let failed: unknown = null
    for (const row of rows) {
      if (row.status === 'idle') continue
      try {
        if (await isOurs(String(row.id), String(row.session_key))) await sock.call('session.interrupt', { session_id: String(row.id) })
      } catch (e) {
        failed = e
      }
    }
    if (failed) throw chatError(failed)
  }

  /** Waits out the resumes after a reconnect that this conversation depends on. */
  private async settled(rec: Rec): Promise<void> {
    await (isShare(rec.profile) ? this.resync : this.ownResync)
  }

  /** The open session's runtime id (waits out a reconnect). */
  private async runtimeOf(storedId: string): Promise<{ sock: ChatSocketLike; runtime: string }> {
    const rec = this.records.get(storedId)
    if (!rec) throw new Error(NOT_OPEN)
    const sock = await this.ready()
    await this.settled(rec)
    if (!rec.runtime || this.records.get(storedId) !== rec) throw new Error(NOT_OPEN)
    return { sock, runtime: rec.runtime }
  }

  async usage(storedId: string): Promise<ChatUsage> {
    const { sock, runtime } = await this.runtimeOf(storedId)
    try {
      return toUsage(await sock.call('session.usage', { session_id: runtime }))
    } catch (e) {
      throw chatError(e)
    }
  }

  async contextBreakdown(storedId: string): Promise<ContextBreakdownData> {
    const { sock, runtime } = await this.runtimeOf(storedId)
    try {
      const r = await sock.call('session.context_breakdown', { session_id: runtime }, SLASH_TIMEOUT_MS)
      return {
        categories: (Array.isArray(r?.categories) ? r.categories : [])
          .filter((c: any) => typeof c?.id === 'string')
          .map((c: any) => ({ id: c.id, label: typeof c.label === 'string' && c.label ? c.label : c.id, tokens: num(c.tokens) })),
        contextUsed: num(r?.context_used),
        contextMax: num(r?.context_max),
        estimated: r?.context_estimated === true
      }
    } catch (e) {
      throw chatError(e)
    }
  }

  /** Built-in commands the app can run, then the profile's skills. */
  async commands(profile: string, storedId?: string): Promise<SlashCommandInfo[]> {
    const sock = await this.ready()
    const runtime = storedId ? this.records.get(storedId)?.runtime : undefined
    try {
      const r = await sock.call('commands.catalog', runtime ? { session_id: runtime } : { profile })
      return toCommands(r)
    } catch (e) {
      throw chatError(e)
    }
  }

  /** `/name arg`: slash.exec, then command.dispatch for skills / send / alias directives (as the engine desktop does). */
  async slash(storedId: string, command: string): Promise<SlashResult> {
    // The engine would run the command in the share's session, outside its rules.
    if (isShare(this.records.get(storedId)?.profile)) throw new LocalizedError('sharing.noSlash')
    const { sock, runtime } = await this.runtimeOf(storedId)
    const text = command.trim().replace(/^\/+/, '')
    const [name = '', ...rest] = text.split(/\s+/)
    if (!name) throw new LocalizedError('chat.emptyCommand')
    const arg = rest.join(' ')
    let execError: unknown = null
    try {
      const r = await sock.call('slash.exec', { session_id: runtime, command: text }, SLASH_TIMEOUT_MS)
      const d = toDispatch(r)
      if (d) return d.kind === 'alias' ? this.slash(storedId, `/${d.target}${arg ? ` ${arg}` : ''}`) : d
      const out = typeof r?.output === 'string' && r.output ? r.output : tMain('chat.slash.noOutput', { name })
      return { kind: 'output', text: typeof r?.warning === 'string' && r.warning ? `${r.warning}\n${out}` : out }
    } catch (e) {
      execError = e
    }
    try {
      const d = toDispatch(await sock.call('command.dispatch', { session_id: runtime, name, arg }, SLASH_TIMEOUT_MS))
      if (!d) throw new LocalizedError('chat.invalidCommandReply')
      return d.kind === 'alias' ? this.slash(storedId, `/${d.target}${arg ? ` ${arg}` : ''}`) : d
    } catch (e) {
      // "not a quick/plugin/skill command" only means the fallback had nothing: the slash.exec error is the real one.
      const routing = e instanceof Error && /not a quick\/plugin\/(?:bundle\/)?skill command/i.test(e.message)
      throw chatError(routing && execError ? execError : e)
    }
  }

  /** The profile of an open session (undefined when it is not open). */
  profileOf(storedId: string): string | undefined {
    return this.records.get(storedId)?.profile
  }

  /** The method of an open server request (undefined when it is not open). */
  pendingMethod(requestId: string): string | undefined {
    return this.pending.get(String(requestId))?.req.method
  }

  /** Answers a server request (approval choice, clarify answers, sudo/secret value). A guest's approval: once or no, whoever answers, and `whole` with a once that inbox could not show whole; another answer is refused and the request stays open.
   * `o.guest`: the share whose guest answers, which is the only one to answer its question and never its approval. */
  respond(requestId: string, result: object, o: { guest?: string } = {}): void {
    const id = String(requestId)
    const p = this.pending.get(id)
    if (!p) throw new Error(NOT_ACTIVE)
    if (p.narrowed ? o.guest !== undefined : !belongs(p.profile, o.guest)) throw new LocalizedError('sharing.guestChat')
    if (p.narrowed) {
      const choice = (result as { choice?: unknown } | null | undefined)?.choice ?? 'deny'
      if (!p.req.params.choices.includes(choice)) throw new LocalizedError('sharing.onceOnly')
      // `whole`: from the card that shows all of it.
      if (choice === 'once' && cutParts(p.req.params.asked).cut && (result as { whole?: unknown }).whole !== true) throw new LocalizedError('sharing.openToAllow')
      result = { choice } // not `all`: that answers every waiting command
    }
    const sock = this.socket
    if (!sock) throw new Error(CHAT_UNAVAILABLE)
    this.dropPending(id)
    sock.reply(id, result && typeof result === 'object' ? result : {})
  }

  /** Nobody views the session: mark it closed; release it unless a turn runs or is about to. */
  private closeRec(storedId: string): void {
    const rec = this.records.get(storedId)
    if (!rec) return
    rec.open = false
    if (!this.atWork(rec) && !this.keeps(rec)) this.release(rec)
  }

  /** The renderer left the session. The mapping stays until a running turn ends (its requests go to the inbox). */
  close(storedId: string, client = 'desktop'): void {
    const rec = this.records.get(storedId)
    if (!rec) return
    if (this.dropOpen(storedId, client)) this.closeRec(storedId)
  }

  /**
   * Closes in the engine a guest's conversation that nothing was ever written into. Not any other: what that says is
   * kept, and it could be opened again, but the engine ends its background jobs with it, of which it tells nothing.
   */
  private leave(sock: ChatSocketLike, runtime: string): void {
    void (async () => sock.call('session.close', { session_id: runtime }))().catch(() => {})
  }

  /**
   * The session list (a page of it) and what the read found: `starting` = the engine's session store is not
   * initialized yet (empty list), `busy` = the store stayed busy through the retries (empty list, try again).
   */
  async sessionsPage(query: SessionsQuery = {}): Promise<SessionsPage> {
    try {
      const { value, state } = await readSessionList(() => this.fetchSessions(query), [] as SessionListItem[], this.storeRetry)
      return { sessions: value, state }
    } catch (e) {
      throw chatError(e)
    }
  }

  /** The session list; a busy store fails with "try again", an engine still starting gives an empty list. */
  async sessions(query: SessionsQuery = {}): Promise<SessionListItem[]> {
    const r = await this.sessionsPage(query)
    if (r.state === 'busy') throw sessionListError('busy')
    return r.sessions
  }

  private async fetchSessions(query: SessionsQuery): Promise<SessionListItem[]> {
    const profile = query.profile || 'default'
    if (query.q && query.q.trim()) {
      const r = await this.http.get<{ results?: SessionRowDto[] }>('/api/sessions/search', {
        q: query.q.trim(),
        profile,
        limit: LIST_LIMIT
      })
      return (r?.results ?? []).map((x) => {
        const id = String(x.id ?? x.session_id)
        const lineage = lineageOf(x, id)
        return {
          id,
          title: notelessPreview(x.title),
          preview: notelessPreview(x.snippet ?? x.preview),
          lastActive: x.last_active ?? null,
          source: x.source ?? null,
          profile: x.profile ?? profile,
          // The search does not name the parent.
          origin: 'unknown',
          ...(lineage ? { lineage } : {}),
          ...(x.pinned ? { pinned: true } : {})
        }
      })
    }
    const r = await this.http.get<{ sessions?: SessionRowDto[] }>('/api/sessions', {
      profile,
      order: 'recent',
      archived: 'exclude',
      limit: LIST_LIMIT,
      offset: Math.max(0, Math.floor(Number(query.offset) || 0)),
      ...(query.automatic ? { sources: 'kanban,cron,subagent' } : { exclude_sources: AUTOMATIC_SOURCES.join(',') })
    })
    return (r?.sessions ?? []).map((x) => {
      const id = String(x.id)
      const lineage = lineageOf(x, id)
      return {
        id,
        title: notelessPreview(x.title),
        preview: notelessPreview(x.preview),
        lastActive: x.last_active ?? null,
        source: x.source ?? null,
        profile: x.profile ?? profile,
        ...(lineage ? { lineage } : {}),
        ...originOf(x),
        ...(x.pinned ? { pinned: true } : {}),
        ...(query.automatic ? { startedAt: x.started_at ?? null, endedAt: x.ended_at ?? null, endReason: x.end_reason ?? null } : {})
      }
    })
  }

  /**
   * One stored conversation as the list shows it (no preview); null when it is deleted, or archived and not asked for so.
   * `wentOn`: the engine continued it under a new id.
   */
  async sessionById(id: string, profile: string, o: { archived?: boolean } = {}): Promise<(SessionListItem & { wentOn?: true }) | null> {
    let x: SessionRowDto
    try {
      x = await this.http.get<SessionRowDto>(`/api/sessions/${encodeURIComponent(id)}`, { profile })
    } catch (e) {
      if (e instanceof EngineHttpError && e.status === 404) return null
      throw chatError(e)
    }
    // The engine also answers to the beginning of an id.
    if (x?.id !== id || (x.archived && !o.archived)) return null
    return {
      id,
      title: notelessPreview(x.title),
      preview: notelessPreview(x.preview),
      lastActive: x.last_active ?? x.last_activity_at ?? x.ended_at ?? x.started_at ?? null,
      source: x.source ?? null,
      profile: x.profile ?? profile,
      ...originOf(x),
      ...(x.pinned ? { pinned: true } : {}),
      ...(wentOn(x) ? { wentOn: true } : {})
    }
  }

  /** Rename and/or pin a stored session. */
  async updateSession(id: string, profile: string, patch: SessionPatch): Promise<void> {
    if (!SESSION_ID.test(id)) throw new Error(NOT_FOUND)
    this.assertOwn(id, profile)
    const body: Record<string, unknown> = { profile: profile || 'default' }
    if (typeof patch.title === 'string') {
      const title = patch.title.trim().slice(0, 200)
      if (!title) throw new LocalizedError('common.emptyTitle')
      body.title = title
    }
    if (typeof patch.pinned === 'boolean') body.pinned = patch.pinned
    if (Object.keys(body).length === 1) return
    try {
      await this.http.send('PATCH', `/api/sessions/${encodeURIComponent(id)}`, body)
    } catch (e) {
      throw sessionEditError(e)
    }
  }

  /** Deletes a stored session (and its files) for good. The engine deletes every id of the conversation: returns them. */
  async deleteSession(id: string, profile: string): Promise<string[]> {
    if (!SESSION_ID.test(id)) throw new Error(NOT_FOUND)
    this.assertOwn(id, profile)
    try {
      const r = await this.http.send<{ deleted_ids?: unknown } | undefined>('DELETE', `/api/sessions/${encodeURIComponent(id)}`, undefined, { profile: profile || 'default' })
      const gone = Array.isArray(r?.deleted_ids) ? r.deleted_ids.filter((x): x is string => typeof x === 'string') : []
      return [...new Set([id, ...gone])]
    } catch (e) {
      throw sessionEditError(e)
    }
  }

  // ---- internals ----

  /** A guest's conversation is written by its guest, every other one by the owner. */
  private assertWriter(rec: Rec, guest?: string): void {
    if (!belongs(rec.profile, guest)) throw new LocalizedError('sharing.guestChat')
  }

  private assertOwn(id: string, profile: string): void {
    if (isShare(profile) || isShare(this.records.get(id)?.profile)) throw new LocalizedError('sharing.guestChat')
  }

  private keeps(rec: Rec): boolean {
    if (rec.waking) return true
    return isShare(rec.profile) && (!rec.temp || !!rec.submitting) && rec.readOnly !== 'automatic'
  }

  /** A guest's conversation that nobody views, with no turn running and no request open. */
  private idle(rec: Rec): boolean {
    return isShare(rec.profile) && this.openTotal(rec.key) === 0 && !rec.running && !rec.submitting && ![...this.pending.values()].some((p) => p.storedId === rec.key)
  }

  private goesOn(rec: Rec): boolean {
    return !isShare(rec.profile) || this.guestGoesOn?.(rec.key) !== false
  }

  /** It is not taken up again, only read. */
  private setAside(rec: Rec): void {
    const { running } = rec
    if (rec.runtime && this.byRuntime.get(rec.runtime) === rec.key) this.byRuntime.delete(rec.runtime)
    rec.runtime = undefined
    rec.running = false
    rec.readOnly = 'automatic'
    if (!rec.open) return this.release(rec)
    if (running) this.emitEvent(rec.key, 'resync', { lastSeq: rec.lastSeq })
  }

  /** Null for the owner's own bots. */
  private guestOf(profile: string): InboxItem['guest'] | null {
    if (!isShare(profile)) return null
    try {
      const s = this.share?.(profile)
      if (s) return { name: s.guestName, bot: s.botName, ...(s.guestId ? { id: s.guestId } : {}) }
    } catch (e) {
      console.error('[chat] share lookup failed', e)
    }
    return { name: profile, bot: profile }
  }

  private async ready(): Promise<ChatSocketLike> {
    const sock = this.socket
    if (!sock) throw new Error(CHAT_UNAVAILABLE)
    try {
      await sock.whenReady(this.readyTimeoutMs)
    } catch {
      throw new Error(CHAT_UNAVAILABLE)
    }
    if (this.socket !== sock) throw new Error(CHAT_UNAVAILABLE)
    return sock
  }

  private async page(rec: Pick<Rec, 'serverId' | 'profile'>, offset: number): Promise<OlderPage> {
    let r: { messages?: StoredRow[]; pagination?: { returned?: number } }
    try {
      r = await retryStoreOpen(() => this.http.get(`/api/sessions/${encodeURIComponent(rec.serverId)}/messages`, {
        profile: rec.profile,
        order: 'latest',
        limit: PAGE,
        ...(offset ? { offset } : {}),
        include_compacted: false,
        // image parts would come back as data URLs inside the content arrays; we show [image] instead
        inline_images: false
      }), this.storeRetry)
    } catch (e) {
      throw chatError(e)
    }
    // order=latest pages back from the newest but returns each page chronologically; sort by id anyway.
    const rows = Array.isArray(r?.messages) ? [...r.messages].sort((a, b) => Number(a?.id) - Number(b?.id)) : []
    const returned = typeof r?.pagination?.returned === 'number' ? r.pagination.returned : rows.length
    return { rows, hasOlder: returned === PAGE }
  }

  private snapshot(rec: Rec, rows: StoredRow[], hasOlder: boolean): OpenedSession {
    return {
      storedId: rec.key,
      profile: rec.profile,
      title: rec.title,
      rows,
      hasOlder,
      running: rec.running,
      readOnly: rec.readOnly,
      pending: [...this.pending.values()].filter((p) => p.storedId === rec.key).map((p) => p.req)
    }
  }

  private bind(rec: Rec, runtime: string): void {
    if (rec.runtime && this.byRuntime.get(rec.runtime) === rec.key) this.byRuntime.delete(rec.runtime)
    rec.runtime = runtime
    this.byRuntime.set(runtime, rec.key)
  }

  private release(rec: Rec): void {
    const { socket: sock } = this
    const runtime = this.mapped(rec) && isShare(rec.profile) ? rec.runtime : undefined
    this.openCounts.delete(rec.key)
    if (rec.runtime && this.byRuntime.get(rec.runtime) === rec.key) this.byRuntime.delete(rec.runtime)
    rec.runtime = undefined
    if (this.records.get(rec.key) === rec) this.records.delete(rec.key)
    for (const [id, p] of this.pending) if (p.storedId === rec.key) this.dropPending(id)
    // The engine keeps what nobody closes; a guest's new ones that are never written into would pile up there.
    if (sock && runtime && rec.temp && !rec.tried) this.leave(sock, runtime)
  }

  private dropPending(id: string): void {
    const p = this.pending.get(id)
    if (!p) return
    this.pending.delete(id)
    if (p.inboxKey) this.store.resolve(p.inboxKey)
    try {
      this.emit('settled', p.storedId, id)
    } catch (e) {
      console.error('[chat] settled consumer threw', e)
    }
  }

  private setStatus(s: ChatStatus): void {
    if (s !== 'off' && !this.socket) return
    if (s === this.current) return
    this.current = s
    this.emit('status', s)
  }

  private emitEvent(storedId: string, type: string, payload: any, seq?: number): void {
    try {
      this.emit('event', { storedId, type, payload, seq })
    } catch (e) {
      console.error('[chat] event consumer threw', e)
    }
  }

  private onEvent(e: WireEvent): void {
    if (!e) return
    const p = e.payload ?? {}
    // approval.cancelled / session.reclaimed are broadcast with an empty params.session_id and the
    // runtime id in the payload (tui_gateway/session_lifecycle.py).
    const sid = typeof e.session_id === 'string' && e.session_id ? e.session_id
      : BROADCAST.has(e.type) && typeof p.session_id === 'string' && p.session_id ? p.session_id
      : undefined
    const key = sid === undefined ? undefined : this.byRuntime.get(sid)
    const rec = key === undefined ? undefined : this.records.get(key)
    if (!rec) {
      if (e.type === 'approval.cancelled') this.cancelApprovals(p)
      return
    }
    if (typeof e.seq === 'number') rec.lastSeq = e.seq
    if (e.type === 'session.reclaimed') return this.reclaimed(rec)
    switch (e.type) {
      case 'message.start':
        rec.running = true
        rec.handedAt = undefined
        break
      case 'message.complete':
        rec.running = false
        rec.handedAt = undefined
        rec.waking = false
        break
      case 'session.title':
        if (typeof p.title === 'string') rec.title = stripNotes(p.title, true)
        break
      case 'request.cancel':
        if (p.id !== undefined) this.dropPending(String(p.id))
        break
      case 'approval.cancelled': {
        const ids: unknown[] | null = Array.isArray(p.request_ids) ? p.request_ids : null
        for (const [id, q] of this.pending) {
          if (q.storedId !== rec.key || q.req.method !== 'approval') continue
          if (!ids || ids.includes(q.req.params?.request_id) || ids.includes(id)) this.dropPending(id)
        }
        break
      }
    }
    this.emitEvent(rec.key, e.type, e.payload, e.seq)
    if (e.type === 'error') this.notBegun(rec)
    if (e.type === 'message.complete' && !rec.open && !this.keeps(rec)) this.release(rec)
  }

  /** An approval.cancelled we cannot route by runtime: drop our approvals by their request_id. */
  private cancelApprovals(p: any): void {
    const ids: unknown[] = Array.isArray(p?.request_ids) ? p.request_ids : []
    if (!ids.length) return
    const hit = new Set<string>()
    for (const [id, q] of this.pending) {
      if (q.req.method !== 'approval' || !ids.includes(q.req.params?.request_id)) continue
      this.dropPending(id)
      hit.add(q.storedId)
    }
    for (const storedId of hit) this.emitEvent(storedId, 'approval.cancelled', p)
  }

  /**
   * The server reclaimed our runtime (idle timeout, LRU, orphan reap). A closed session is released;
   * an open one is resumed again on the same socket and the renderer reloads its transcript.
   */
  private reclaimed(rec: Rec): void {
    rec.running = false
    if (rec.runtime && this.byRuntime.get(rec.runtime) === rec.key) this.byRuntime.delete(rec.runtime)
    rec.runtime = undefined
    for (const [id, q] of [...this.pending]) {
      if (q.storedId !== rec.key) continue
      this.dropPending(id)
      this.emitEvent(rec.key, 'request.cancel', { id, reason: 'reclaimed' })
    }
    const sock = this.socket
    if (!rec.open || !sock) {
      this.release(rec)
      return
    }
    if (!this.goesOn(rec)) return this.setAside(rec)
    // wasRunning=true: the renderer always reloads (a turn may have ended with the old runtime).
    const p = this.resumeOne(sock, rec, new Set(), true).catch((e) => console.error('[chat] resume after reclaim failed', e))
    this.resync = p.finally(() => {
      if (this.resync === p) this.resync = null
    })
    if (!isShare(rec.profile)) this.ownResync = this.resync
  }

  private onRequest(r: ServerRequest): void {
    const runtime = r?.params?.session_id
    const key = typeof runtime === 'string' ? this.byRuntime.get(runtime) : undefined
    const rec = key === undefined ? undefined : this.records.get(key)
    if (!rec) {
      console.warn(`[chat] server request '${r?.method}' for an unknown session; ignored`)
      return
    }
    this.raise(rec, r)
  }

  private attentive(): boolean {
    try {
      return this.isRendererAttentive()
    } catch {
      return false // unknown: better an extra notification than a missed approval
    }
  }

  /** Answers a server request the app has no UI for, so the agent does not wait up to 300 s. */
  private refuseUnknown(r: ServerRequest): void {
    const sock = this.socket
    if (!this.loggedUnknown.has(r.method)) {
      this.loggedUnknown.add(r.method)
      console.info(`[chat] server request '${r.method}' has no UI in the app; answered at once`)
    }
    if (!sock) return
    if (VALUE_PROMPT(r.method)) sock.reply(r.id, asksChoice(r.params) ? {} : { value: '' })
    else if (WINDOW_BRIDGE(r.method)) sock.replyError(r.id, 4404, 'not shown')
    else sock.replyError(r.id, -32601, 'no handler')
  }

  private raise(rec: Rec, r: ServerRequest): void {
    // Known already (e.g. re-listed in open_requests after a reconnect): keep it, no second notification.
    if (this.pending.has(r.id)) return
    if (!HANDLED.has(r.method)) return this.refuseUnknown(r)
    const guest = this.guestOf(rec.profile)
    if ((guest || !this.shown(rec)) && DECLINE_IN_BACKGROUND.has(r.method)) {
      // Nobody can type a password into a closed session, and nobody may into a guest's: decline like the UI does.
      this.socket?.reply(r.id, { value: '' })
      return
    }
    const req: ServerRequest = { id: r.id, method: r.method, params: r.params }
    const narrow = !!guest && r.method === 'approval'
    const p: Pending = { storedId: rec.key, profile: rec.profile, req: narrow ? narrowed(req, guest) : req, narrowed: narrow }
    // A guest's question is the guest's to answer.
    if (BACKGROUND_INBOX.has(r.method) && (!guest || narrow)) {
      // Always listed in the inbox; who is notified depends on whether somebody is looking at it.
      const item: InboxItem = {
        key: `chat:${rec.key}:${r.id}`,
        kind: 'chat-approval',
        title: (guest && rec.title ? visible(rec.title) : rec.title) || 'Chat',
        who: rec.profile,
        sessionId: rec.key,
        requestId: r.id,
        request: narrow ? guestRequestInfo(p.req) : requestInfo(p.req),
        summary: typeof p.req.params?.description === 'string' ? p.req.params.description : p.req.params?.command,
        at: Math.floor(Date.now() / 1000),
        ...(guest ? { guest } : {})
      }
      p.inboxKey = item.key
      let tell = !!guest // always, and never as seen: the guest's bot waits for the owner
      let seen = false
      try {
        const isNew = this.store.upsertExternal(item)
        if (!guest) {
          tell = isNew
          seen = this.shown(rec) && this.attentive()
        }
      } catch (e) {
        console.error('[chat] inbox item for a background request failed', e)
      }
      try {
        if (tell) this.notify([item], seen)
      } catch (e) {
        console.error('[chat] notification for a background request failed', e)
      }
    }
    this.pending.set(r.id, p)
    try {
      this.emit(guest && !narrow ? 'guestRequest' : 'request', rec.key, p.req)
    } catch (e) {
      console.error('[chat] request consumer threw', e)
    }
  }

  /** Raises a resume's `open_requests`; returns the ids it listed. */
  private raiseOpen(rec: Rec, list: unknown): string[] {
    if (!Array.isArray(list)) return []
    const ids: string[] = []
    for (const x of list) {
      const req = toRequest(x)
      if (!req) continue
      ids.push(req.id)
      const known = this.pending.get(req.id)
      if (known) {
        const now = { ...known.req, params: req.params }
        known.req = known.narrowed ? narrowed(now, this.guestOf(rec.profile)) : now
      }
      else this.raise(rec, req)
    }
    return ids
  }

  /**
   * Resumes one record on `sock` (reconnect, reclaim). Ids its open_requests list go into `listed`;
   * the renderer gets a 'resync' when a turn was or is running. A failure releases the record.
   * False: the connection broke off meanwhile, and the next one tries a guest's conversation again.
   */
  private async resumeOne(sock: ChatSocketLike, rec: Rec, listed: Set<string>, wasRunning: boolean): Promise<boolean> {
    try {
      const res = await sock.call('session.resume', { session_id: rec.serverId, profile: rec.profile, omit_messages: true }, RESUME_TIMEOUT_MS)
      if (this.isGone(sock, rec, res)) return true
      this.bind(rec, String(res.session_id))
      rec.running = !!res?.running
      if (rec.running) rec.handedAt = undefined
      for (const id of this.raiseOpen(rec, res?.open_requests)) listed.add(id)
      if (wasRunning || rec.running) this.emitEvent(rec.key, 'resync', { lastSeq: rec.lastSeq })
    } catch (e) {
      if (this.socket !== sock || this.records.get(rec.key) !== rec) return true
      if (e instanceof SocketClosedError && this.keeps(rec)) {
        if (rec.runtime) this.byRuntime.delete(rec.runtime)
        rec.runtime = undefined
        return false
      }
      if (rec.temp && e instanceof RpcError && e.code === 4007) {
        // Never submitted, so there is nothing to resume: start a fresh one behind the same key.
        try {
          const res = await sock.call('session.create', this.createParams(rec.profile, {}))
          if (this.isGone(sock, rec, res)) return true
          const before = rec.serverId
          rec.serverId = String(res.stored_session_id)
          this.projects?.sessionRenewed(rec.profile, before, rec.serverId)
          this.bind(rec, String(res.session_id))
          return true
        } catch (e2) {
          e = e2
        }
      }
      this.emitEvent(rec.key, 'error', { message: chatError(e).message })
      rec.running = false
      this.release(rec)
    }
    return true
  }

  /** Let go of while it was resumed as `res`, which then nobody needs. */
  private isGone(sock: ChatSocketLike, rec: Rec, res: any): boolean {
    if (this.socket === sock && this.records.get(rec.key) === rec) return false
    if (this.socket === sock && isShare(rec.profile) && rec.temp && !rec.tried && !this.records.has(rec.key)) this.leave(sock, String(res?.session_id))
    return true
  }

  /** After a reconnect: every mapped session is resumed on the new socket, the owner's first. */
  private async resumeAll(ownDone: () => void): Promise<void> {
    const sock = this.socket
    if (!sock) return
    // Requests still listed in a resume's open_requests are kept (same inbox item, no new
    // notification); the ones no longer listed are cancelled at the end.
    const before = new Set(this.pending.keys())
    const listed = new Set<string>()
    const cutOff = new Set<string>()
    const resume = async (rec: Rec): Promise<void> => {
      if (this.records.get(rec.key) !== rec) return
      if (rec.readOnly === 'automatic' || (!rec.runtime && !this.keeps(rec))) return
      if (this.idle(rec)) this.release(rec)
      else if (!this.goesOn(rec)) this.setAside(rec)
      else if (!(await this.resumeOne(sock, rec, listed, rec.running))) cutOff.add(rec.key)
    }
    const recs = [...this.records.values()]
    for (const rec of recs) if (!isShare(rec.profile)) await resume(rec)
    ownDone()
    for (const rec of recs) if (isShare(rec.profile)) await resume(rec)
    if (this.socket !== sock) return
    for (const id of before) {
      const p = this.pending.get(id)
      if (!p || listed.has(id) || cutOff.has(p.storedId)) continue
      this.dropPending(id)
      this.emitEvent(p.storedId, 'request.cancel', { id, reason: 'reconnect' })
    }
    // Closed sessions whose turn ended while we were away need no mapping any more.
    for (const rec of [...this.records.values()]) if (!rec.open && !this.atWork(rec) && !this.keeps(rec)) this.release(rec)
  }
}
