import { randomUUID } from 'node:crypto'
import type { Handlers } from '../../../core/remote-handlers'
import { GUEST_TOOLS, GUEST_WAITING, type ChatUsage, type OlderPage, type OpenedSession, type ServerRequest, type SessionListItem, type SessionsPage, type StoredRow } from '../../../shared/chat'
import { LocalizedError } from '../../../shared/i18n/errors'
import { IPC } from '../../../shared/ipc'
import { isRemote, parseRemote, remoteBot, remoteSession } from '../../../shared/sharing-guest'
import type { GuestOpened } from '../../../shared/sharing-protocol'
import type { Connection } from './connection'
import type { Connections } from './connections'
import { failureOf, guestError } from './errors'
import { TURN_MAX_MS, type TurnWindows } from './mcp-gate'
import { clarifyAnswer, clarifyNames, clarifyParams, eventPayload, newestRows, timeOf } from './stranger'

/** The host remembers a message's key for an hour. */
const KEY_MS = 50 * 60_000
/** Of one host. */
const ASKED = 500
/** Open ones in one conversation. */
const QUESTIONS = 100
/**
 * What a host may push into an open conversation since it was loaded; after so much it is loaded again, and until then
 * nothing more is passed on. One answer, with all that its tools gave, stays far below.
 */
const TOO_MUCH = { events: 40_000, size: 8_000_000 }
/** A host may make a conversation load again once in this time. */
const RELOAD_MS = 60_000
/** Events after which a turn runs no longer: the oldest key of the conversation goes. */
const TURN_ENDS: ReadonlySet<string> = new Set(['message.complete', 'error', 'readonly', 'forwarded'])

/** Whether a remote id is anywhere in it, as a value or as a key. */
export function mentionsRemote(v: unknown): boolean {
  const seen = new Set<object>()
  const todo: unknown[] = [v]
  while (todo.length) {
    const x = todo.pop()
    if (typeof x === 'string') {
      if (isRemote(x)) return true
      continue
    }
    if (!x || typeof x !== 'object' || seen.has(x) || ArrayBuffer.isView(x) || x instanceof ArrayBuffer) continue
    seen.add(x)
    if (x instanceof String) todo.push(x.valueOf())
    if (x instanceof Error) todo.push(x.message)
    if (x instanceof Map || x instanceof Set) x.forEach((value: unknown, key: unknown) => todo.push(value, key))
    for (const k of Object.keys(x)) todo.push(k, (x as Record<string, unknown>)[k])
  }
  return false
}

/** A conversation that a view of this app shows. */
interface Open {
  connection: string
  /** Its id as the view knows it. The host may have given it another one since (the engine does, when it compresses). */
  session: string
  hostId: string
  share: string | null
  /** How many views. A view that loads it again closes it first. */
  views: number
  /** The end of what is asked of the host about it: one thing after the other. */
  queue: Promise<unknown>
  /** While it is being opened: something was missed, so it has to be opened once more. */
  missed: boolean
  /** What the person said in it, as it was loaded last; null: not yet. */
  shown: { row: number; text: string }[] | null
  /** The last row of then. */
  last: number
  /** What has arrived since. */
  said: string[]
  /** How many loads are under way: a view pays no heed to `resync` then. */
  opening: number
  /** What was pushed since it was loaded. */
  events: number
  size: number
  /** That was too much: nothing is passed on until it is loaded again. */
  stopped: boolean
  /** The questions on screen. */
  questions: Set<string>
  /** When its host last made it load again. */
  reloaded: number | null
  /** Set while a load waits for its time. */
  later: (() => void) | null
  /**
   * No view shows it, but a turn of the guest's runs or waits in it: its events are watched (never shown) until that
   * turn ends, for TURN_MAX_MS at most (R14). Takes back that limit.
   */
  watching: (() => void) | null
}

/** A message of which it is not known whether it arrived. */
interface Lost {
  /** Should the person send it again. */
  key: string
  at: number
  /** Where the conversation was when it was sent; the host's id of it, as rows get other numbers with another one. Null: not loaded. */
  since: { hostId: string; row: number; others: number } | null
}

/** Once the same, and once only. */
function uniqueBy<T extends { id: string }>(list: readonly T[]): T[] {
  const ids = new Set<string>()
  return list.filter((x) => !ids.has(x.id) && ids.add(x.id))
}

/** The host's id of a turn that begins; null when it gave none (the engine's own turn). */
function turnOf(payload: unknown): string | null {
  const id = payload && typeof payload === 'object' ? (payload as { turn_id?: unknown }).turn_id : undefined
  return typeof id === 'string' && id !== '' && id.length <= 200 ? id : null
}

/**
 * The desktop's handler table, with what is meant for a remote bot sent to its host. A call with a remote id anywhere
 * in it never reaches the handler of this machine: it is one of the calls below, or it is refused. `windows` is told
 * which turns this app started and saw end: a call of the guest's own tools runs only within one of them.
 */
export function routeRemote(handlers: Handlers, connections: Connections, windows?: TurnWindows): Handlers {
  /** By the remote id of the session. */
  const open = new Map<string, Open>()
  /** By session and what they say. */
  const lost = new Map<string, Map<string, Lost>>()
  /** What `chatUpload` gave, by connection. */
  const uploaded = new Map<string, Set<string>>()
  /** The host's names for the parts of the questions on screen, by connection and the question's id. */
  const asked = new Map<string, Map<string, string[]>>()

  /** The connection of a remote id, and the id on its host. */
  function at(id: unknown): { c: Connection; id: string } {
    if (typeof id !== 'string' || !isRemote(id)) throw guestError('notHere') // it is another argument that is remote
    const r = parseRemote(id)
    const c = r && connections.find(r.connection)
    if (!r || !c) throw guestError('unknown')
    return { c, id: r.id }
  }

  // A question's id for the renderer: neither part of it can hold a slash.
  const questionId = (connection: string, session: string, question: string): string => remoteSession(connection, `${session}/${question}`)

  function question(c: Connection, session: string, q: { id: string; params: unknown }): ServerRequest {
    const id = questionId(c.id, session, q.id)
    const all = asked.get(c.id) ?? new Map<string, string[]>()
    asked.set(c.id, all.set(id, clarifyNames(q.params)))
    if (all.size > ASKED) all.delete(all.keys().next().value!)
    return { id, method: 'clarify', params: clarifyParams(q.params) }
  }

  function opened(c: Connection, session: string, o: GuestOpened, { rows, left }: ReturnType<typeof newestRows>): OpenedSession {
    return {
      storedId: remoteSession(c.id, session),
      profile: remoteBot(c.id, o.share),
      title: o.title,
      rows,
      hasOlder: o.hasOlder || left,
      running: o.running,
      readOnly: o.readOnly ? 'oldRules' : false,
      pending: uniqueBy(o.pending).map((q) => question(c, session, q)),
      waiting: o.waiting,
      guestTools: o.guestTools
    }
  }

  function look(c: Connection, session: string): Open {
    const id = remoteSession(c.id, session)
    let o = open.get(id)
    if (!o) open.set(id, (o = { connection: c.id, session, hostId: session, share: null, views: 0, queue: Promise.resolve(), missed: false, shown: null, last: 0, said: [], opening: 0, events: 0, size: 0, stopped: false, questions: new Set(), reloaded: null, later: null, watching: null }))
    o.views++
    // Shown again: an ordinary open conversation.
    o.watching?.()
    o.watching = null
    return o
  }

  function inTurn<T>(o: Open, f: () => Promise<T>): Promise<T> {
    const p = o.queue.then(f)
    o.queue = p.catch(() => {})
    return p
  }

  async function list(q: unknown): Promise<SessionListItem[]> {
    const query = (q && typeof q === 'object' ? q : {}) as Record<string, unknown>
    const { c, id } = at(query.profile)
    if (query.automatic) return []
    const offset = typeof query.offset === 'number' && query.offset > 0 ? Math.floor(query.offset) : 0
    const find = typeof query.q === 'string' ? query.q.toLowerCase() : ''
    return uniqueBy(await c.call('sessions', id, offset))
      .filter((r) => !find || `${r.title ?? ''}\n${r.preview ?? ''}`.toLowerCase().includes(find))
      .map((r) => ({ id: remoteSession(c.id, r.id), title: r.title, preview: r.preview, lastActive: timeOf(r.lastActive), source: null, profile: remoteBot(c.id, id) }))
  }

  const submitOf = (body: string, files: string[]): string => JSON.stringify(['submit', body, files])
  const steerOf = (body: string): string => JSON.stringify(['steer', body])

  function lostOne(remote: string, what: string): Lost | undefined {
    const all = lost.get(remote)
    const x = all?.get(what)
    if (x && Date.now() - x.at < KEY_MS) return x
    all?.delete(what)
    return undefined
  }

  /** Whether the conversation, as it was loaded last, shows a message that was sent into a turn. */
  function shows(o: Open | undefined, since: Lost['since'], body: string): boolean {
    if (!o?.shown || !since || o.hostId !== since.hostId) return false
    return o.shown.filter((x) => x.row > since.row && x.text === body.trim()).length > since.others
  }

  /** It was loaded: `before` of what has arrived had by then. */
  function loaded(o: Open, r: GuestOpened, rows: StoredRow[], before: number): void {
    o.hostId = r.id
    o.share = r.share
    // Never onto another conversation this app shows: its turns are that one's.
    const other = [...open.values()].some((x) => x !== o && x.connection === o.connection && (x.session === r.id || x.hostId === r.id))
    if (!other) windows?.alias(o.connection, o.session, r.id)
    o.questions = new Set(r.pending.map((q) => q.id))
    o.shown = rows.flatMap((x) => (x.role === 'user' ? [{ row: x.id, text: String(x.display_content ?? x.content ?? '').trim() }] : []))
    o.last = Math.max(0, ...rows.map((x) => x.id))
    o.said.splice(0, before)
    const remote = remoteSession(o.connection, o.session)
    lost.get(remote)?.forEach((x, what, all) => {
      const [kind, body] = JSON.parse(what) as [string, string]
      if (kind === 'steer' && shows(o, x.since, body)) all.delete(what)
    })
  }

  /**
   * It is known by now whether these ordinary messages arrived: the same text is another one. Not so those sent into a
   * turn: the bot may take one later, as the next message, and until then nothing shows it (`loaded` sees when one does).
   */
  function settle(remote: string, which?: ReadonlySet<object>): void {
    const all = lost.get(remote)
    all?.forEach((x, what) => {
      if (what.startsWith('["submit"') && (!which || which.has(x))) all.delete(what)
    })
  }

  /** Tells the views of a conversation to load it again; after the answer of the call that is being made, which they wait for. */
  function reload(c: Connection, storedId: string): void {
    setTimeout(() => {
      const o = open.get(storedId)
      if (c.state === 'live' && o?.views) resync(storedId, o)
    }, 0)
  }

  /** Closes it at the host, and forgets it, unless a view opened it again meanwhile. */
  async function shut(c: Connection, storedId: string, o: Open): Promise<void> {
    await c.call('close', o.session).catch(() => {})
    if (!o.views && open.get(storedId) === o) {
      open.delete(storedId)
      windows?.stopped(c.id, o.session) // its turns are no longer watched
    }
  }

  /** A watched conversation whose turn is over (or was lost): closed as the guest asked. */
  function unwatch(storedId: string, o: Open): Promise<void> {
    if (!o.watching || o.views || open.get(storedId) !== o) return Promise.resolve()
    o.watching()
    o.watching = null
    return inTurn(o, async () => {
      if (o.views) return
      const c = connections.find(o.connection)
      if (c) await shut(c, storedId, o)
    })
  }

  /** Tells the views to load a conversation again, because of something its host did: now, or when it is time again. */
  function resync(storedId: string, o: Open): void {
    const { clock } = connections
    const wait = o.reloaded === null ? 0 : o.reloaded + RELOAD_MS - clock.now()
    const go = (): void => {
      o.later = null
      if (!o.views || open.get(storedId) !== o) return
      o.reloaded = clock.now()
      connections.send(IPC.chatEvent, { storedId, type: 'resync', payload: {} })
    }
    if (wait <= 0) go()
    else o.later ??= clock.after(wait, go)
  }

  /** It is being loaded: what was pushed before counts no more. */
  function fresh(o: Open): void {
    o.events = o.size = 0
    o.stopped = false
    // A load that waits stays: another view may need it.
  }

  /** Counts what a host pushes into a conversation; false when it is not to be passed on. */
  function takes(storedId: string, o: Open, payload: unknown): boolean {
    if (o.stopped) return false
    o.events++
    o.size += JSON.stringify(payload).length
    if (o.events > TOO_MUCH.events || o.size > TOO_MUCH.size) {
      o.stopped = true
      // A view that loads would pay no heed: it is told afterwards.
      if (!o.opening) resync(storedId, o)
      return false
    }
    return true
  }

  /** Sends a message so that the bot gets it once, however often it has to be asked. */
  async function once<T extends { remaining: number }>(remote: string, c: Connection, what: string, ask: (key: string) => Promise<T>): Promise<T> {
    const before = lostOne(remote, what)
    const key = before?.key ?? randomUUID()
    const [kind, body] = JSON.parse(what) as [string, string]
    const was = open.get(remote)
    const since = before ? before.since : was?.shown ? { hostId: was.hostId, row: was.last, others: was.said.filter((x) => x === body.trim()).length } : null
    try {
      const r = await c.again(() => ask(key))
      lost.get(remote)?.delete(what)
      const o = open.get(remote)
      o?.said.push(body.trim())
      const other = lost.get(remote)?.get(steerOf(body))
      if (other?.since) other.since.others++
      const share = o?.share
      if (share) c.setRemaining(share, r.remaining)
      return r
    } catch (e) {
      // It may have been loaded while it was being asked.
      if (failureOf(e) === 'unreachable' && connections.find(c.id) === c && !(kind === 'steer' && shows(open.get(remote), since, body))) {
        const all = lost.get(remote) ?? new Map<string, Lost>()
        lost.set(remote, all.set(what, { key, at: before?.at ?? Date.now(), since }))
      } else lost.get(remote)?.delete(what)
      throw e
    }
  }

  const routed: Handlers = {
    [IPC.guestDownload]: (...args) => handlers[IPC.guestDownload](...args),

    [IPC.sessions]: (q: unknown) => list(q),
    [IPC.sessionsPage]: async (q: unknown): Promise<SessionsPage> => ({ sessions: await list(q), state: 'ready' }),

    [IPC.chatOpen]: async (session: unknown): Promise<OpenedSession> => {
      const { c, id } = at(session)
      // Before it is asked, so that no event is missed; and also if it fails: it is loaded when the host is back.
      const o = look(c, id)
      o.opening++
      return inTurn(o, async () => {
        if (!o.views) throw guestError('notFound') // closed again: nobody waits for it
        const before = new Set<object>(lost.get(session as string)?.values())
        const said = o.said.length
        fresh(o)
        o.missed = false
        let r: GuestOpened
        try {
          r = await c.call('open', id)
        } catch (e) {
          // It broke off, but the host is there (again): nobody will say so once more.
          if (failureOf(e) !== 'unreachable' || c.state !== 'live') throw e
          o.missed = false
          r = await c.call('open', id)
        }
        // A view that waits for this does not load it again when it is told to.
        if (o.missed && c.state === 'live') {
          o.missed = false
          try {
            r = await c.call('open', id)
          } catch {
            o.missed = true // what came first is better than nothing
          }
          if (o.missed) reload(c, session as string)
        }
        // It shows now whether the message arrived: the same text is another one.
        settle(session as string, before)
        const cut = newestRows(r.rows)
        loaded(o, r, cut.rows, said)
        return opened(c, id, r, cut)
      }).finally(() => {
        o.opening--
        if (o.stopped) reload(c, session as string)
      })
    },
    [IPC.chatCreate]: async (bot: unknown): Promise<OpenedSession> => {
      const { c, id } = at(bot)
      const r = await c.call('create', id)
      const cut = newestRows(r.rows)
      loaded(look(c, r.id), r, cut.rows, 0)
      return opened(c, r.id, r, cut)
    },
    [IPC.chatClose]: async (session: unknown): Promise<void> => {
      const { c, id } = at(session)
      const o = open.get(session as string)
      if (!o || !o.views || --o.views > 0) return
      await inTurn(o, async () => {
        if (o.views) return // opened again
        // The guest left in the middle of a turn: the bot may still ask for the guest's tools in it (R14).
        if (windows?.busy(c.id, o.session)) {
          o.watching = connections.clock.after(TURN_MAX_MS, () => void unwatch(session as string, o))
          return
        }
        await shut(c, session as string, o)
      })
    },
    [IPC.chatOlder]: async (session: unknown, offset: unknown): Promise<OlderPage> => {
      const { c, id } = at(session)
      const r = await c.call('older', id, typeof offset === 'number' ? offset : 0)
      const { rows, left } = newestRows(r.rows)
      return { rows, hasOlder: r.hasOlder || left }
    },

    [IPC.chatSubmit]: async (session: unknown, text: unknown, attachments: unknown): Promise<{ status: string }> => {
      const { c, id } = at(session)
      const body = String(text ?? '')
      const files = Array.isArray(attachments) ? attachments.map(String) : []
      // Only what went up there: the path of a file of this machine is nobody's business.
      if (!files.every((f) => uploaded.get(c.id)?.has(f))) throw guestError('notFound')
      // It was sent into a turn, which may be over: asked the same way with the same key, the host does it once, or says no.
      if (!files.length && lostOne(session as string, steerOf(body))) {
        try {
          const r = await once(session as string, c, steerOf(body), (key) => c.call('steer', id, body, key))
          if (r.status === 'queued') {
            reload(c, session as string) // its answer may have been given already
            return { status: 'queued' }
          }
        } catch (e) {
          if (failureOf(e) === 'unreachable') throw e
        }
      }
      // Before it is sent: its turn may begin before the answer comes.
      const since = windows?.since(c.id, id) ?? 0
      const submit = async (key: string): Promise<{ status: 'streaming' | 'queued'; remaining: number }> => {
        const r = await c.call('submit', id, body, files, key)
        // A turn this app started: while it runs, the bot of this conversation (and no other) may ask for the guest's own
        // tools in it. A conversation whose bot is not known yet gets no turn, nor one no longer open or watched: an
        // answer that came after it was shut would leave a key for a later turn.
        const o = open.get(session as string)
        if ((r.status === 'streaming' || r.status === 'queued') && o?.share && (o.views > 0 || o.watching)) windows?.sent(c.id, id, key, since, o.share)
        return r
      }
      return { status: (await once(session as string, c, submitOf(body, files), submit)).status }
    },
    [IPC.chatSteer]: async (session: unknown, text: unknown): Promise<{ status: string }> => {
      const { c, id } = at(session)
      const body = String(text ?? '')
      return { status: (await once(session as string, c, steerOf(body), (key) => c.call('steer', id, body, key))).status }
    },
    [IPC.chatInterrupt]: async (session: unknown): Promise<{ status: string }> => {
      const { c, id } = at(session)
      // Before it is asked: whether the host stops or not, the guest wants no more of it.
      windows?.stopped(c.id, id)
      await c.call('interrupt', id)
      return { status: 'interrupted' }
    },
    [IPC.chatRespond]: async (question: unknown, answer: unknown): Promise<void> => {
      const { c, id } = at(question)
      const slash = id.lastIndexOf('/')
      const names = asked.get(c.id)?.get(question as string)
      if (slash < 1 || !names) throw new LocalizedError('chat.notActive')
      try {
        await c.call('respond', id.slice(0, slash), id.slice(slash + 1), clarifyAnswer(answer, names))
        asked.get(c.id)?.delete(question as string)
        const session = id.slice(0, slash)
        for (const o of open.values()) if (o.connection === c.id && o.session === session) o.questions.delete(id.slice(slash + 1))
      } catch (e) {
        throw failureOf(e) === 'notFound' ? new LocalizedError('chat.notActive') : e
      }
    },
    [IPC.chatUpload]: async (bytes: unknown, name: unknown, bot: unknown): Promise<{ path: string; size: number }> => {
      const { c, id } = at(bot)
      if (!(bytes instanceof Uint8Array)) throw new LocalizedError('common.emptyFile')
      const path = await c.upload(id, String(name ?? ''), bytes)
      const names = uploaded.get(c.id) ?? new Set()
      uploaded.set(c.id, names.add(path))
      return { path, size: bytes.byteLength }
    },

    [IPC.chatCommands]: async () => [],
    [IPC.chatUsage]: async (): Promise<ChatUsage> => ({ contextUsed: 0, contextMax: 0, input: 0, output: 0, reasoning: 0, calls: 0, compressions: 0 })
  }

  // ---- what the hosts push. Only through `connections.send`: the app's broadcaster feeds the phone too.

  connections.onPush((c, p) => {
    // The guest's own MCP servers have their own listener (Task 8).
    if (p.type === 'changed' || p.type === 'ping' || p.type === 'mcpCall' || p.type === 'mcpCancel') return
    for (const [storedId, o] of open) {
      if ((!o.views && !o.watching) || o.connection !== c.id || (o.session !== p.session && o.hostId !== p.session)) continue
      if (!o.views) {
        // Watched only: its turns are followed, nothing is shown.
        if (p.type !== 'chat') continue
        const t = p.event.type
        if (t === 'message.start') windows?.started(c.id, o.session, turnOf(p.event.payload))
        else if (TURN_ENDS.has(t)) windows?.ended(c.id, o.session)
        else if (t === 'resync') windows?.stopped(c.id, o.session)
        if (!windows?.busy(c.id, o.session)) void unwatch(storedId, o)
        continue
      }
      if (p.type === 'guestTools') {
        // The banner: from now on it does not write to shared memory. Once is enough, and a reload says it again.
        if (takes(storedId, o, {})) connections.send(IPC.chatEvent, { storedId, type: GUEST_TOOLS, payload: {} })
      } else if (p.type === 'waiting') {
        if (takes(storedId, o, p.on)) connections.send(IPC.chatEvent, { storedId, type: GUEST_WAITING, payload: { on: p.on, ...(p.unanswered ? { unanswered: true } : {}) } })
      } else if (p.type === 'question') {
        const { id } = p.question
        if ((o.questions.size >= QUESTIONS && !o.questions.has(id)) || !takes(storedId, o, clarifyParams(p.question.params))) continue
        o.questions.add(id)
        connections.send(IPC.chatRequest, storedId, question(c, o.session, p.question))
      } else {
        const { type, seq } = p.event
        // Also when nothing more is passed on: turns begin and end all the same. After a resync what ran is not known.
        if (type === 'message.start') windows?.started(c.id, o.session, turnOf(p.event.payload))
        else if (TURN_ENDS.has(type)) windows?.ended(c.id, o.session)
        else if (type === 'resync') windows?.stopped(c.id, o.session)
        const payload = eventPayload(type, p.event.payload)
        if (!payload) continue
        if (type === 'resync') o.missed = true
        if (type === 'message.complete') settle(storedId)
        if (!takes(storedId, o, payload)) continue
        if (type === 'resync' && !o.opening) {
          resync(storedId, o)
          continue
        }
        if (type === 'request.cancel') {
          o.questions.delete(payload.id as string)
          payload.id = questionId(c.id, o.session, payload.id as string)
          asked.get(c.id)?.delete(payload.id as string)
        }
        connections.send(IPC.chatEvent, { storedId, type, payload, ...(seq === undefined ? {} : { seq }) })
      }
    }
  })

  /** The connections that were live when last heard of. */
  const live = new Set(connections.all().filter((c) => c.state === 'live').map((c) => c.id))
  connections.onState((c) => {
    if (c.state !== 'live') {
      windows?.dropped(c.id) // what ends meanwhile is not seen
      // What is only watched goes: its turn is not followed through a break.
      for (const [k, o] of open) {
        if (o.connection !== c.id || o.views || !o.watching) continue
        o.watching()
        open.delete(k)
      }
      return void live.delete(c.id)
    }
    if (live.has(c.id)) return
    live.add(c.id)
    // What happened meanwhile is not known: the views load their conversations again, which opens them there too.
    for (const [storedId, o] of open) {
      if (!o.views || o.connection !== c.id) continue
      o.missed = true
      connections.send(IPC.chatEvent, { storedId, type: 'resync', payload: {} })
    }
  })
  connections.onGone((id) => {
    live.delete(id)
    windows?.dropped(id)
    uploaded.delete(id)
    asked.delete(id)
    for (const [k, o] of open) {
      if (o.connection !== id) continue
      o.watching?.()
      open.delete(k)
    }
    for (const k of lost.keys()) if (parseRemote(k)?.connection === id) lost.delete(k)
  })

  return Object.fromEntries(
    Object.entries(handlers).map(([channel, local]) => [
      channel,
      (...args: unknown[]): unknown => {
        if (!mentionsRemote(args)) return local(...args)
        return Object.hasOwn(routed, channel) ? routed[channel](...args) : Promise.reject(guestError('notHere'))
      }
    ])
  )
}
