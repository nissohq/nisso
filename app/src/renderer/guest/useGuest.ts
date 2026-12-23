import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { parseRemote, type ConnectionView, type OwnMcpView, type ToolQuestion } from '../../shared/sharing-guest'
import type { GuestBot } from '../../shared/sharing-protocol'
import type { NissoApi } from '../../shared/ipc'
import { translateLive } from '../../shared/i18n/errors'
import { errorText } from '../ui/errorText'

interface Snapshot {
  list: ConnectionView[]
  /** Main has said what there is. */
  loaded: boolean
  /** Why it did not. */
  error: string | null
}

/** 2096. */
const MAX_TIME = 4_000_000_000_000

const NONE: Snapshot = { list: [], loaded: false, error: null }

interface Store {
  get(): Snapshot
  subscribe(cb: () => void): () => void
}

function makeStore(api: NissoApi): Store {
  let now = NONE
  let started = false
  const listeners = new Set<() => void>()
  const set = (s: Snapshot): void => {
    now = s
    for (const l of listeners) l()
  }
  const start = (): void => {
    if (started) return
    started = true
    api.onGuestChanged?.((list) => set({ list, loaded: true, error: null }))
    Promise.resolve()
      .then(() => api.guestConnections?.())
      // What was pushed meanwhile is newer.
      .then((list) => void (!now.loaded && Array.isArray(list) && set({ list, loaded: true, error: null })))
      .catch((e: unknown) => void (!now.loaded && set({ ...NONE, error: errorText(e) })))
  }
  return {
    get: () => now,
    subscribe: (cb) => {
      listeners.add(cb)
      start()
      return () => void listeners.delete(cb)
    }
  }
}

const stores = new WeakMap<object, Store>()
const NO_STORE: Store = { get: () => NONE, subscribe: () => () => {} }

/** The hosts this machine is connected to: one list for all that show it. */
export function useGuestConnections(): Snapshot {
  const api = window.nisso as NissoApi | undefined
  let store = api ? stores.get(api) : NO_STORE
  if (!store) stores.set(api!, (store = makeStore(api!)))
  return useSyncExternalStore(store.subscribe, store.get)
}

/** What stands in the way of talking to a lent bot; `live` when nothing does. */
export type Reach = 'live' | 'connecting' | 'unreachable' | 'suspended' | 'expired' | 'tooOld' | 'stranger' | 'ended' | 'gone' | 'stopped' | 'quota'

export function reachOf(c: ConnectionView | null, bot: GuestBot | null, loaded: boolean): Reach {
  if (!c) return loaded ? 'ended' : 'connecting'
  if (c.state === 'joining') return 'connecting'
  if (c.state !== 'live') return c.state
  if (!bot) return 'gone'
  if (bot.state === 'stopped') return 'stopped'
  return bot.remaining <= 0 ? 'quota' : 'live'
}

export interface RemoteBot {
  connection: ConnectionView | null
  bot: GuestBot | null
  reach: Reach
  host: string
  name: string
}

export const hostOf = (c: Pick<ConnectionView, 'hostName'> | null): string => c?.hostName || translateLive('guest.someHost')

/** The lent bot of a remote id. */
export function useRemoteBot(profile: string): RemoteBot {
  const { list, loaded } = useGuestConnections()
  const at = parseRemote(profile)
  const connection = list.find((c) => c.id === at?.connection) ?? null
  const bot = connection?.bots.find((b) => b.share === at?.id) ?? null
  return { connection, bot, reach: reachOf(connection, bot, loaded), host: hostOf(connection), name: bot?.name ?? translateLive('guest.someBot') }
}

const AGAIN_MS = 3 * 60_000

/** While the day's messages of a lent bot are used up, asks its host now and then whether there are more. Null: not needed. */
export function useQuotaWatch(connection: string | null): void {
  useEffect(() => {
    if (!connection) return
    const ask = (): void => void Promise.resolve(window.nisso.guestRetry(connection)).catch(() => {})
    ask()
    const every = setInterval(ask, AGAIN_MS)
    const midnight = new Date()
    midnight.setHours(24, 0, 5, 0)
    const tomorrow = setTimeout(ask, midnight.getTime() - Date.now())
    window.addEventListener('focus', ask)
    return () => {
      clearInterval(every)
      clearTimeout(tomorrow)
      window.removeEventListener('focus', ask)
    }
  }, [connection])
}

/** A time that can be shown, or null. */
export const validTime = (ms: number | null | undefined): number | null => (typeof ms === 'number' && ms >= 0 && ms <= MAX_TIME ? ms : null)

/** It never let this machine in: the host refused, or never answered. */
export const neverJoined = (c: Pick<ConnectionView, 'state' | 'hostName'>): boolean => c.state === 'ended' && !c.hostName

/** Draws again every half minute: for what says how long ago something was. */
export function useNow(): number {
  const [, draw] = useState(0)
  useEffect(() => {
    const t = setInterval(() => draw((n) => n + 1), 30_000)
    return () => clearInterval(t)
  }, [])
  return Date.now()
}

/** Some bot of this host allows the guest's own MCP servers: the same test as the main process's `allowed`. */
export const allowsOwnMcp = (c: ConnectionView): boolean => c.state !== 'ended' && c.bots.some((b) => b.rules.guestMcp === true)

/**
 * 16: what the guest lends one host. Asked again whenever the main process says something of it changed (a server
 * started or failed) and whenever the hosts' list does (a host that stops allowing it).
 */
export function useOwnMcp(connection: string): {
  view: OwnMcpView | null
  error: string | null
  lend(server: string, on: boolean): void
  forget(server: string, tool: string): void
} {
  const { list } = useGuestConnections()
  const [view, setView] = useState<OwnMcpView | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [asked, setAsked] = useState(0)
  useEffect(() => window.nisso.onGuestMcpChanged?.(() => setAsked((n) => n + 1)), [])
  useEffect(() => {
    let on = true
    Promise.resolve()
      .then(() => window.nisso.guestOwnMcp(connection))
      .then((v) => on && setView(v))
      .catch((e: unknown) => on && setError(errorText(e)))
    return () => {
      on = false
    }
  }, [connection, asked, list])
  const act = useCallback((p: Promise<OwnMcpView>) => {
    setError(null)
    p.then(setView).catch((e: unknown) => setError(errorText(e)))
  }, [])
  return {
    view,
    error,
    lend: (server, on) => act(Promise.resolve().then(() => window.nisso.guestLendMcp(connection, server, on))),
    forget: (server, tool) => act(Promise.resolve().then(() => window.nisso.guestForgetAlways(connection, server, tool)))
  }
}

// ---- 17: the questions of the guest's own tools. One list for all that show them; each is shown in one place only.

interface Questions {
  list: ToolQuestion[]
  /** Conversations on screen, each with how many views show it: their questions are shown there, not in the stack. */
  shown: ReadonlyMap<string, number>
}

const NO_QUESTIONS: Questions = { list: [], shown: new Map() }

interface QuestionStore {
  get(): Questions
  subscribe(cb: () => void): () => void
  show(session: string): () => void
}

/** At most so many are kept: the main process caps them per connection, a stray push should not grow the list. */
const MAX_QUESTIONS = 32

function makeQuestions(api: NissoApi): QuestionStore {
  let now = NO_QUESTIONS
  let started = false
  const listeners = new Set<() => void>()
  const set = (q: Questions): void => {
    now = q
    for (const l of listeners) l()
  }
  const start = (): void => {
    if (started) return
    started = true
    api.onGuestToolAsk?.((q) => {
      if (!q || typeof q.id !== 'string' || typeof q.session !== 'string') return
      set({ ...now, list: [...now.list.filter((x) => x.id !== q.id), q].slice(-MAX_QUESTIONS) })
    })
    api.onGuestToolDone?.((id) => set({ ...now, list: now.list.filter((x) => x.id !== id) }))
  }
  return {
    get: () => now,
    subscribe: (cb) => {
      listeners.add(cb)
      start()
      return () => void listeners.delete(cb)
    },
    show: (session) => {
      const shown = new Map(now.shown)
      shown.set(session, (shown.get(session) ?? 0) + 1)
      set({ ...now, shown })
      return () => {
        const after = new Map(now.shown)
        const n = (after.get(session) ?? 1) - 1
        if (n > 0) after.set(session, n)
        else after.delete(session)
        set({ ...now, shown: after })
      }
    }
  }
}

const questionStores = new WeakMap<object, QuestionStore>()
const NO_QUESTION_STORE: QuestionStore = { get: () => NO_QUESTIONS, subscribe: () => () => {}, show: () => () => {} }

function questionStore(): QuestionStore {
  const api = window.nisso as NissoApi | undefined
  if (!api) return NO_QUESTION_STORE
  let store = questionStores.get(api)
  if (!store) questionStores.set(api, (store = makeQuestions(api)))
  return store
}

/** The questions waiting for the guest, and the conversations on screen. */
export function useToolQuestions(): Questions {
  const store = questionStore()
  return useSyncExternalStore(store.subscribe, store.get)
}

/** The questions of this conversation, which it shows itself: the stack leaves them out while it is on screen. */
export function useConversationQuestions(session: string | null): ToolQuestion[] {
  const store = questionStore()
  const { list } = useSyncExternalStore(store.subscribe, store.get)
  useEffect(() => (session ? store.show(session) : undefined), [store, session])
  return session ? list.filter((q) => q.session === session) : []
}
