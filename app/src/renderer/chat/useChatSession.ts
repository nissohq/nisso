import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { GUEST_TOOLS, GUEST_WAITING, SAID, SECRET_METHODS, type ChatEvent, type ChatStatus, type OpenedSession, type ServerRequest, type SlashResult } from '../../shared/chat'
import { isMobile } from '../mobile/platform'
import { decodeError } from '../../shared/i18n/errors'
import { errorText } from '../ui/errorText'
import { addQueuedMessage, addSaid, addSteerMessage, addUserMessage, applyEvent, joinPages, resumeTurn, rowsToMessages, type ChatMessage } from './model'
import { translateLive } from '../../shared/i18n/errors'
import { stripNotes } from '../../shared/projects'
import { isRemote } from '../../shared/sharing-guest'

export type ReadOnly = OpenedSession['readOnly']

export const PASSWORD_NOTICE_KEY = 'chat.notice.password'
export const FORWARDED_NOTICE_KEY = 'chat.notice.forwarded'
/** Session events that are not message state. */
const META = new Set(['readonly', 'session.title', 'request.cancel', 'approval.cancelled', 'forwarded', GUEST_WAITING, GUEST_TOOLS, SAID])

/** Drops the empty pending reply placeholder (nothing will stream into it). */
const dropEmptyPending = (m: ChatMessage[]): ChatMessage[] =>
  m.filter((x) => !(x.role === 'assistant' && x.status === 'pending' && x.parts.length === 0))

export interface ChatSession {
  messages: ChatMessage[]
  isRunning: boolean
  readOnly: ReadOnly
  /** Open approval / clarify / sudo / secret requests, oldest first. */
  pending: ServerRequest[]
  hasOlder: boolean
  loadOlder: () => Promise<void>
  /** `display` = the bubble text when it differs from what is sent (a skill's full prompt). */
  send: (text: string, attachments?: string[], display?: string) => Promise<boolean>
  /** Sends through the host's `onSend`, also while a turn runs: the message is then one of its own, after that turn. */
  say: (text: string, attachments?: string[], display?: string) => Promise<boolean>
  /** Runs an engine `/command` (creates the session first in a new conversation). Output lands in `slashOutputs`. */
  /** `unsent`: the message that it became did not reach the host's `onSend`; the view puts the command back. */
  runSlash: (command: string) => Promise<(SlashResult & { unsent?: true }) | null>
  /** Results of `/commands` run here, oldest first. */
  slashOutputs: SlashOutput[]
  /** Text sent while a turn runs: it goes into that turn (or, if it just ended, as a normal prompt). */
  steer: (text: string) => Promise<boolean>
  stop: () => Promise<void>
  respond: (id: string, result: object) => Promise<void>
  status: ChatStatus
  title: string | null
  /** System lines shown under the transcript (e.g. a password prompt left for the Mac). */
  notices: string[]
  error: string | null
  loading: boolean
  loadingOlder: boolean
  /** A lent bot's turn waits for its owner's approval. */
  waiting: boolean
  /** A shared bot's conversation: the host did not answer an approval in time, since the last message. */
  unanswered: boolean
  /** A lent bot's conversation in which the guest's own MCP servers were on offer. */
  guestTools: boolean
  /** What is shown is what the last load brought, or a new conversation; false also after a load that failed. */
  loaded: boolean
  /** How many loads have failed since the last one that worked. */
  failed: number
  /** Loads the open conversation again; an error that is shown stays until that worked. */
  reload: () => void
}

export interface SlashOutput {
  id: number
  command: string
  /** null while it runs. */
  text: string | null
  error?: boolean
}

/** A message to a remote bot or through `onSend` that is on its way, or that a load which began before it arrived may not show. */
interface Sending {
  text: string
  /** The bubble's text, when it differs. */
  display?: string
  files?: string[]
  /** How many messages of the same text were on screen before. */
  before: number
  /** It arrived: what loads from now on shows it. */
  arrived: boolean
  /** It goes after the running turn, not into it. */
  queued?: boolean
}

const userText = (m: ChatMessage): string | null => (m.role === 'user' ? m.parts.map((p) => (p.type === 'text' ? p.text : '')).join('') : null)
const localId = (m: ChatMessage): boolean => m.id.startsWith('local:')
const timesSaid = (msgs: ChatMessage[], text: string): number => msgs.filter((m) => userText(m) === text).length

/** The loaded conversation, with the messages that have not arrived at the host yet. */
function withSending(msgs: ChatMessage[], sending: Iterable<Sending>, running: boolean): ChatMessage[] {
  for (const s of sending) {
    const last = msgs.findLastIndex((m) => m.role === 'user')
    const arrived = timesSaid(msgs, s.text) > s.before || (last >= 0 && userText(msgs[last]) === s.text && (running || last === msgs.length - 1))
    if (!arrived) msgs = s.queued ? addQueuedMessage(msgs, s.display ?? s.text, s.files) : s.files?.length ? addUserMessage(msgs, s.text, s.files) : addSteerMessage(msgs, s.text)
  }
  return msgs
}

/** Without the bubble of a message that failed, whatever its id is since the conversation was loaded again. */
function withoutUnsent(msgs: ChatMessage[], text: string): ChatMessage[] {
  const at = msgs.findLastIndex((m) => localId(m) && userText(m) === text)
  return at < 0 ? msgs : msgs.filter((m, i) => i !== at && !(i > at && m.role === 'assistant' && m.status === 'pending' && m.parts.length === 0))
}

/** The last bubble of this text is of a message that surely did not go out. */
function refuse(msgs: ChatMessage[], text: string): ChatMessage[] {
  const at = msgs.findLastIndex((m) => localId(m) && userText(m) === text)
  return at < 0 ? msgs : msgs.map((m, i) => (i === at ? { ...m, isRefused: true } : m))
}

/** Which of this Mac's windows this is; the iPhone app, where there is no document, is none of them. */
const thisWindow = (): string => (typeof document === 'undefined' ? 'phone' : document.documentElement.dataset.view === 'edge-chat' ? 'edge' : 'desktop')

let slashSeq = 0

const lastAssistant = (msgs: ChatMessage[]) => {
  for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].role === 'assistant') return msgs[i]
  return undefined
}

/** The machine said that it does not know, or nothing was heard of it: not a refusal. */
function isNotKnown(e: unknown): boolean {
  const d = decodeError(e)
  if (!d) return false
  if (d.params.mayBeSent || ['mobile.macOffline', 'mobile.noAnswer', 'mobile.genericError', 'homebase.homeUnreachable'].includes(d.code)) return true
  // An answer that broke off, or one of what stands in front of the machine.
  const status = Number(d.params.status)
  return d.code === 'mobile.httpError' && (status < 400 || status === 408 || status >= 500)
}

const NO_MESSAGE: ChatMessage = { id: '', role: 'assistant', parts: [], status: 'complete', createdAt: 0 }

let runningSeq = 0

/**
 * One chat session in the renderer. Subscribes to events/requests before `chatOpen`, buffers the
 * events that arrive while the transcript loads, closes the session on unmount / id change and
 * reopens it when the chat connection comes back after 'off'.
 */
export function useChatSession(
  storedId: string | null,
  profile: string,
  opts: {
    onCreated?: (storedId: string) => void
    getCreateModel?: () => string | undefined
    getCreateProject?: () => string | undefined
    /** Sends the owner's messages in place of `chatSubmit` (see `say`). */
    onSend?: (text: string, attachments?: string[]) => Promise<unknown>
    /** A message did not go because the machine does not have these files any more: their names there. Before `send` or `say` ends. */
    onFilesGone?: (files: string[]) => void
    /** No answer came, so the message may have gone out all the same. Before `send` or `say` ends. */
    onNotKnown?: (text: string, files: readonly string[]) => void
  } = {}
): ChatSession {
  const api = window.nisso
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [readOnly, setReadOnly] = useState<ReadOnly>(false)
  const [pending, setPending] = useState<ServerRequest[]>([])
  const [hasOlder, setHasOlder] = useState(false)
  const [status, setStatus] = useState<ChatStatus>('live')
  const [title, setTitle] = useState<string | null>(null)
  const [notices, setNotices] = useState<string[]>([])
  const [slashOutputs, setSlashOutputs] = useState<SlashOutput[]>([])
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [loaded, setLoaded] = useState(storedId === null)
  const [failed, setFailed] = useState(0)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [waiting, setWaiting] = useState(false)
  const [unanswered, setUnanswered] = useState(false)
  const [guestTools, setGuestTools] = useState(false)
  const loadingRef = useRef(false)
  const olderRef = useRef(false)
  /** Stored row ids on screen: an older page overlapping them (the window shifts) adds nothing twice. */
  const seenRef = useRef(new Set<number>())

  /** The session this view shows (the prop, or the one `send` created). */
  const idRef = useRef<string | null>(null)
  /** Events/requests buffered while `chatOpen` is in flight; null when not opening. */
  const bufRef = useRef<{ events: ChatEvent[]; requests: ServerRequest[] } | null>(null)
  const genRef = useRef(0)
  const sendingRef = useRef(new Set<Sending>())
  const messagesRef = useRef(messages)
  messagesRef.current = messages
  /** Rows loaded from REST (for `chatOlder`'s offset). */
  const rowsRef = useRef(0)
  /** Ids already handled (answered, declined or dropped): a re-delivery must not resurrect them. */
  const doneRef = useRef(new Set<string>())
  const statusRef = useRef<ChatStatus>('live')
  /** The connection was 'off' (signed out) since the last 'live': main forgot every session. */
  const wasOffRef = useRef(false)
  /** The last open failed (the engine was still starting, or being updated): tried again at the next 'live'. */
  const failedRef = useRef(false)
  const onCreatedRef = useRef(opts.onCreated)
  onCreatedRef.current = opts.onCreated
  const getCreateModelRef = useRef(opts.getCreateModel)
  getCreateModelRef.current = opts.getCreateModel
  const onSendRef = useRef(opts.onSend)
  onSendRef.current = opts.onSend
  const getCreateProjectRef = useRef(opts.getCreateProject)
  getCreateProjectRef.current = opts.getCreateProject

  /** Phone: no password goes over the bridge. The request stays open for the Mac (or its timeout). */
  const leaveForMac = useCallback((req: ServerRequest) => {
    if (doneRef.current.has(req.id)) return
    doneRef.current.add(req.id)
    setNotices((n) => [...n, translateLive(PASSWORD_NOTICE_KEY)])
  }, [])

  const addRequest = useCallback(
    (req: ServerRequest) => {
      if (!req || typeof req.id !== 'string') return
      if (SECRET_METHODS.has(req.method) && isMobile()) return leaveForMac(req)
      if (doneRef.current.has(req.id)) return
      setPending((p) => (p.some((x) => x.id === req.id) ? p : [...p, req]))
    },
    [leaveForMac]
  )

  const dropRequest = useCallback((match: (r: ServerRequest) => boolean) => {
    setPending((p) => {
      const keep = p.filter((r) => !match(r))
      for (const r of p) if (match(r)) doneRef.current.add(r.id)
      return keep.length === p.length ? p : keep
    })
  }, [])

  const open = useCallback(
    (id: string, isQuiet = false) => {
      const gen = ++genRef.current
      bufRef.current = { events: [], requests: [] }
      loadingRef.current = true
      failedRef.current = false
      olderRef.current = false
      setLoadingOlder(false)
      setLoading(true)
      if (!isQuiet) setError(null)
      const arrived = [...sendingRef.current].filter((s) => s.arrived)
      api
        .chatOpen(id, profile)
        .then((o: OpenedSession) => {
          if (gen !== genRef.current) return
          const buf = bufRef.current ?? { events: [], requests: [] }
          bufRef.current = null
          rowsRef.current = o.rows.length
          seenRef.current = new Set(o.rows.map((r) => r.id))
          let msgs = rowsToMessages(o.rows)
          if (o.running) msgs = resumeTurn(msgs, `local:running:${++runningSeq}`)
          // Events are applied after the transcript, request cards are deduped by id. A turn that
          // ended during the fetch is already in the REST rows: then only meta events apply.
          const rest: ChatEvent[] = []
          for (const e of buf.events) {
            if (e.type === 'resync') continue // this open already reloaded everything
            if (META.has(e.type)) rest.push(e)
            else if (o.running) msgs = applyEvent(msgs, e)
          }
          for (const s of arrived) sendingRef.current.delete(s)
          const shown = withSending(msgs, sendingRef.current, o.running)
          // What was loaded is older than a message that has arrived: the turn that began meanwhile is not in it.
          const began = shown !== msgs && !o.running ? buf.events.findLastIndex((e) => e.type === 'message.start') : -1
          setMessages(began < 0 ? shown : buf.events.slice(began).filter((e) => e.type !== 'resync' && !META.has(e.type)).reduce(applyEvent, shown))
          setReadOnly(o.readOnly)
          setHasOlder(o.hasOlder)
          setTitle(o.title)
          setWaiting(!!o.waiting)
          setGuestTools(o.guestTools === true)
          setPending([])
          for (const r of [...o.pending, ...buf.requests]) addRequest(r)
          for (const e of rest) handleMetaRef.current(e)
          loadingRef.current = false
          setLoading(false)
          setLoaded(true)
          setFailed(0)
          if (isQuiet) setError(null)
        })
        .catch((e: unknown) => {
          if (gen !== genRef.current) return
          bufRef.current = null
          loadingRef.current = false
          failedRef.current = true
          setLoading(false)
          setLoaded(false)
          setFailed((n) => n + 1)
          setError(errorText(e))
        })
    },
    [api, profile, addRequest]
  )

  /** Non-message events; false when the event is message state for the reducer. */
  function handleMeta(e: ChatEvent): boolean {
    const p = e.payload ?? {}
    switch (e.type) {
      case 'readonly':
        setReadOnly(p.readOnly === 'automatic' || p.readOnly === 'oldRules' || p.readOnly === 'guest' ? p.readOnly : 'elsewhere')
        return true
      case 'session.title':
        if (typeof p.title === 'string') setTitle(stripNotes(p.title, true))
        return true
      case 'request.cancel':
        if (p.id !== undefined) dropRequest((r) => r.id === String(p.id))
        return true
      case 'approval.cancelled': {
        const ids: unknown[] | null = Array.isArray(p.request_ids) ? p.request_ids : null
        dropRequest((r) => r.method === 'approval' && (!ids || ids.includes(r.id) || ids.includes(r.params?.request_id)))
        return true
      }
      case GUEST_WAITING:
        setWaiting(p.on === true)
        setUnanswered(p.unanswered === true)
        return true
      case GUEST_TOOLS:
        setGuestTools(true)
        return true
      case SAID:
        if (p.from !== thisWindow() && typeof p.text === 'string')
          // What was loaded meanwhile may have it already.
          setMessages((m) => (userText(m.findLast((x) => x.role === 'user') ?? m[0] ?? NO_MESSAGE) === p.text && loadingRef.current ? m : addSaid(m, p.text, p.files)))
        return true
      case 'forwarded':
        // The gateway owner runs the prompt; its reply streams there, not here.
        setMessages(dropEmptyPending)
        setNotices((n) => [...n, translateLive(FORWARDED_NOTICE_KEY)])
        return true
    }
    return false
  }
  const handleMetaRef = useRef(handleMeta)
  handleMetaRef.current = handleMeta

  // 1) Subscriptions first (declared before the open effect, so they run before chatOpen).
  useEffect(() => {
    const offE = api.onChatEvent((e) => {
      if (!e || e.storedId !== idRef.current) return
      if (bufRef.current) {
        bufRef.current.events.push(e)
        return
      }
      if (e.type === 'resync') {
        const id = idRef.current
        if (!id) return
        // Main counts who looks at a remote conversation: loading it again is no second one.
        if (isRemote(id)) void api.chatClose(id).catch(() => {})
        open(id)
        return
      }
      if (handleMetaRef.current(e)) return
      setMessages((m) => applyEvent(m, e))
    })
    const offR = api.onChatRequest((sid, req) => {
      if (sid !== idRef.current) return
      if (bufRef.current) bufRef.current.requests.push(req)
      else addRequest(req)
    })
    const unsubscribe = () => {
      offE()
      offR()
    }
    // A lent bot's conversation does not go through the engine of this machine: main sends it `resync`.
    if (isRemote(profile)) return unsubscribe
    const offS = api.onChatStatus((s) => {
      statusRef.current = s
      setStatus(s)
      if (s === 'off') wasOffRef.current = true
      // Main forgot every session while signed out: open ours again once live (also via connecting). The same for one
      // that could not be opened while the engine was not up.
      if (s === 'live' && (wasOffRef.current || failedRef.current)) {
        wasOffRef.current = false
        if (idRef.current) open(idRef.current)
      }
    })
    let live = true
    api
      .chatStatus()
      .then((s) => {
        if (!live) return
        statusRef.current = s
        setStatus(s)
        if (s === 'off') wasOffRef.current = true
      })
      .catch(() => {})
    return () => {
      live = false
      unsubscribe()
      offS()
    }
  }, [api, open, addRequest, profile])

  // 2) Open (or reset for a new conversation); close the previous session on id change.
  useEffect(() => {
    const prev = idRef.current
    // Same session already on screen: the parent adopted the one `send` created.
    if (storedId !== null && storedId === prev) return
    if (prev) void api.chatClose(prev).catch(() => {})
    failedRef.current = false
    idRef.current = storedId
    doneRef.current = new Set()
    sendingRef.current = new Set()
    rowsRef.current = 0
    seenRef.current = new Set()
    olderRef.current = false
    setLoadingOlder(false)
    setMessages([])
    setPending([])
    setNotices([])
    setSlashOutputs([])
    setReadOnly(false)
    setWaiting(false)
    setUnanswered(false)
    setGuestTools(false)
    setHasOlder(false)
    setTitle(null)
    setError(null)
    setLoaded(storedId === null)
    setFailed(0)
    if (storedId) open(storedId)
    else {
      genRef.current++
      bufRef.current = null
      loadingRef.current = false
      setLoading(false)
    }
  }, [api, storedId, open])

  // Unmount: close whatever is open (a created session included).
  useEffect(
    () => () => {
      const id = idRef.current
      idRef.current = null
      genRef.current++
      if (id) void api.chatClose(id).catch(() => {})
    },
    [api]
  )

  const onFilesGoneRef = useRef(opts.onFilesGone)
  onFilesGoneRef.current = opts.onFilesGone
  const tellGone = useCallback((e: unknown): boolean => {
    const d = decodeError(e)
    if (d?.code !== 'chat.attachedGone') return false
    onFilesGoneRef.current?.(String(d.params.file).split('/'))
    return true
  }, [])
  const onNotKnownRef = useRef(opts.onNotKnown)
  onNotKnownRef.current = opts.onNotKnown

  /** The open session's id; a new conversation creates it (the caller reports `created` via onCreated). */
  const ensureSession = useCallback(async (): Promise<{ id: string; created: boolean }> => {
    const cur = idRef.current
    if (cur) return { id: cur, created: false }
    const model = getCreateModelRef.current?.()
    const project = getCreateProjectRef.current?.()
    const o = await (project ? api.chatCreate(profile, undefined, model, undefined, project) : api.chatCreate(profile, undefined, model))
    idRef.current = o.storedId
    setTitle(o.title)
    return { id: o.storedId, created: true }
  }, [api, profile])

  const send = useCallback(
    async (text: string, attachments?: string[], display?: string) => {
      const body = text.trim()
      // Attachment-only sends are fine: the service turns the files into refs-only text.
      if ((!body && !attachments?.length) || loadingRef.current) return false
      setError(null)
      setUnanswered(false)
      let id = idRef.current
      let created = false
      const sending: Sending = { text: body, files: attachments, before: timesSaid(messagesRef.current, body), arrived: false }
      if (isRemote(profile)) sendingRef.current.add(sending)
      setMessages((m) => addUserMessage(m, display?.trim() || body, attachments))
      try {
        if (!id) ({ id, created } = await ensureSession())
        const r = attachments?.length ? await api.chatSubmit(id, body, attachments) : await api.chatSubmit(id, body)
        if (r?.status === 'readonly') {
          setReadOnly('elsewhere')
          // Nothing will stream: drop the empty placeholder reply.
          setMessages((m) => refuse(dropEmptyPending(m), display?.trim() || body))
          sendingRef.current.delete(sending)
          if (created) onCreatedRef.current?.(id)
          return false
        }
        sending.arrived = true
        if (created) onCreatedRef.current?.(id)
        return true
      } catch (e) {
        sendingRef.current.delete(sending)
        setError(errorText(e))
        if (!isNotKnown(e)) setMessages((m) => refuse(m, display?.trim() || body))
        else {
          onNotKnownRef.current?.(body, attachments ?? [])
          // It may be in there.
          if (created && id) onCreatedRef.current?.(id)
        }
        // The view puts the text back into the composer.
        if (tellGone(e) || isRemote(profile)) setMessages((m) => withoutUnsent(m, body))
        else setMessages((m) => m.map((x) => (x.role === 'assistant' && x.status === 'pending' ? { ...x, status: 'error' } : x)))
        return false
      }
    },
    [api, ensureSession, profile, tellGone]
  )

  const say = useCallback(async (text: string, attachments: string[] = [], display?: string) => {
    const body = text.trim()
    const bubble = display?.trim() || body
    const via = onSendRef.current
    if (!via || (!body && !attachments.length) || loadingRef.current) return false
    setError(null)
    const sending: Sending = { text: body, display: bubble, files: attachments, before: timesSaid(messagesRef.current, body), arrived: false, queued: true }
    const all = sendingRef.current // another conversation has its own
    all.add(sending)
    setMessages((m) => addQueuedMessage(m, bubble, attachments))
    try {
      await via(body, attachments)
      sending.arrived = true
      return true
    } catch (e) {
      all.delete(sending)
      setError(errorText(e))
      tellGone(e)
      if (isNotKnown(e)) onNotKnownRef.current?.(body, attachments)
      // The view puts the text back into the composer.
      setMessages((m) => withoutUnsent(m, bubble))
      return false
    }
  }, [tellGone])

  const runSlash = useCallback(
    async (command: string): Promise<(SlashResult & { unsent?: true }) | null> => {
      const cmd = command.trim()
      if (!cmd || loadingRef.current) return null
      setError(null)
      const entry = ++slashSeq
      const set = (patch: Partial<SlashOutput>) => setSlashOutputs((o) => o.map((x) => (x.id === entry ? { ...x, ...patch } : x)))
      setSlashOutputs((o) => [...o, { id: entry, command: cmd, text: null }])
      try {
        const { id, created } = await ensureSession()
        if (created) onCreatedRef.current?.(id)
        const r = await api.chatSlash(id, cmd)
        if (idRef.current !== id) return null
        if (r.kind === 'output') set({ text: r.text })
        else setSlashOutputs((o) => o.filter((x) => x.id !== entry))
        if (r.kind !== 'send') return r
        if (!onSendRef.current) await send(r.message, undefined, r.display || cmd)
        else if (!(await say(r.message, undefined, r.display || cmd))) return { ...r, unsent: true }
        return r
      } catch (e) {
        set({ text: errorText(e), error: true })
        return null
      }
    },
    [api, ensureSession, send, say]
  )

  const steer = useCallback(
    async (text: string) => {
      const body = text.trim()
      const id = idRef.current
      if (!body || loadingRef.current) return false
      if (!id) return send(body)
      setError(null)
      setUnanswered(false)
      // Shown at once; the reducer moves the reply below it when the turn takes it.
      const sending: Sending = { text: body, before: timesSaid(messagesRef.current, body), arrived: false }
      if (isRemote(profile)) sendingRef.current.add(sending)
      let mine: string | undefined
      setMessages((m) => {
        const next = addSteerMessage(m, body)
        mine = next[next.length - 1].role === 'user' ? next[next.length - 1].id : next[next.length - 2]?.id
        return next
      })
      const unshow = () => {
        sendingRef.current.delete(sending)
        setMessages((m) => (isRemote(profile) ? withoutUnsent(m, body) : dropEmptyPending(m.filter((x) => x.id !== mine))))
      }
      try {
        const r = await api.chatSteer(id, body)
        if (r?.status !== 'rejected') {
          sending.arrived = true
          return true
        }
        // The turn ended meanwhile: send it as a normal prompt.
        unshow()
        return send(body)
      } catch (e) {
        unshow()
        setError(errorText(e))
        return false
      }
    },
    [api, send, profile]
  )

  const stop = useCallback(async () => {
    const id = idRef.current
    if (!id) return
    try {
      const r = await api.chatInterrupt(id)
      // No turn was running: a pending reply would spin forever.
      if (r?.status === 'not_interrupted' && idRef.current === id)
        setMessages((m) => dropEmptyPending(m).map((x) => (x.status === 'pending' ? { ...x, status: 'complete' } : x)))
    } catch (e) {
      setError(errorText(e))
    }
  }, [api])

  const respond = useCallback(
    async (reqId: string, result: object) => {
      try {
        await api.chatRespond(reqId, result)
        dropRequest((r) => r.id === reqId)
      } catch (e) {
        const msg = errorText(e)
        if (decodeError(e)?.code === 'chat.notActive') dropRequest((r) => r.id === reqId)
        else setError(msg)
      }
    },
    [api, dropRequest]
  )

  const loadOlder = useCallback(async () => {
    const id = idRef.current
    if (!id || olderRef.current) return
    const gen = genRef.current
    olderRef.current = true
    setLoadingOlder(true)
    const current = () => idRef.current === id && genRef.current === gen
    try {
      const page = await api.chatOlder(id, rowsRef.current)
      if (!current()) return
      rowsRef.current += page.rows.length
      const fresh = page.rows.filter((r) => !seenRef.current.has(r.id))
      for (const r of fresh) seenRef.current.add(r.id)
      setMessages((m) => joinPages(rowsToMessages(fresh), m))
      setHasOlder(page.hasOlder)
    } catch (e) {
      if (current()) setError(errorText(e))
    } finally {
      if (current()) {
        olderRef.current = false
        setLoadingOlder(false)
      }
    }
  }, [api])

  const reload = useCallback(() => {
    if (idRef.current && !loadingRef.current) open(idRef.current, true)
  }, [open])

  const isRunning = useMemo(() => lastAssistant(messages)?.status === 'pending', [messages])

  return { messages, isRunning, readOnly, pending, hasOlder, loadOlder, send, say, runSlash, slashOutputs, steer, stop, respond, status, title, notices, error, loading, loadingOlder, waiting, unanswered, guestTools, loaded, failed, reload }
}
