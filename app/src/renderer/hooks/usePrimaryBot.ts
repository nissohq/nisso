import { useEffect, useSyncExternalStore } from 'react'
import type { AppPrefs } from '../../shared/admin'
import type { NissoApi } from '../../shared/ipc'
import { parseRemote, remoteBot, type ConnectionView } from '../../shared/sharing-guest'
import { useGuestConnections } from '../guest/useGuest'
import { MAIN_BOT } from '../../shared/main-bot'
import { LIFECYCLE_EVENT, useBotList } from './useBotNames'

/** The stored choice, one for the whole renderer. Until it is read, or when it cannot be: the main bot. */
class PrimaryStore {
  private name = MAIN_BOT
  /** The lent bot (remote id) chosen for new conversations; '' = none. */
  private lent = ''
  private listeners = new Set<() => void>()
  /** Grows with each choice made here: what was asked before it is out of date. */
  private chosen = 0
  private offConn: (() => void) | null = null

  constructor(private readonly api: Partial<NissoApi> | undefined) {}

  get = (): string => this.name
  getLent = (): string => this.lent

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn)
    if (this.listeners.size === 1) {
      void this.refresh()
      // It may have been chosen on another screen (the phone, the Mac).
      window.addEventListener('focus', this.refresh)
      // Renamed or deleted here.
      window.addEventListener(LIFECYCLE_EVENT, this.refresh)
      this.offConn = this.api?.onConn?.((c) => void (c.server === 'up' && this.refresh())) ?? null
    }
    return () => {
      this.listeners.delete(fn)
      if (this.listeners.size > 0) return
      window.removeEventListener('focus', this.refresh)
      window.removeEventListener(LIFECYCLE_EVENT, this.refresh)
      this.offConn?.()
      this.offConn = null
    }
  }

  refresh = async (): Promise<void> => {
    const { chosen } = this
    try {
      const p = await this.api?.getAppPrefs?.()
      if (p && chosen === this.chosen) this.take(p)
    } catch {
      // what is known stays
    }
  }

  choose = async (name: string): Promise<void> => {
    this.chosen++
    const p = await this.api?.setAppPrefs?.({ primaryBot: name })
    // An older app on the Mac knows nothing of it, and says nothing.
    if (p?.primaryBot !== name) throw new Error('not stored')
    this.take(p)
  }

  chooseLent = async (connection: string, share: string): Promise<void> => {
    this.chosen++
    const p = await this.api?.setAppPrefs?.({ newChatBot: { connection, share } })
    if (p?.newChatBot?.share !== share || p.newChatBot.connection !== connection) throw new Error('not stored')
    this.take(p)
  }

  private take(p: Pick<AppPrefs, 'primaryBot' | 'newChatBot'>): void {
    const name = p.primaryBot || MAIN_BOT
    const lent = p.newChatBot ? remoteBot(p.newChatBot.connection, p.newChatBot.share) : ''
    if (name === this.name && lent === this.lent) return
    this.name = name
    this.lent = lent
    for (const fn of this.listeners) fn()
  }
}

// Keyed by the api object, so a replaced `window.nisso` (tests) starts from an empty store.
const stores = new WeakMap<object, PrimaryStore>()
const NO_API = {}
function storeOf(api: NissoApi | undefined): PrimaryStore {
  const key = api ?? NO_API
  let s = stores.get(key)
  if (!s) stores.set(key, (s = new PrimaryStore(api)))
  return s
}

/** The bot a new conversation starts with: the owner's choice, or the main bot when that one is gone. */
export function usePrimaryBot(): string {
  const store = storeOf(window.nisso)
  const name = useSyncExternalStore(store.subscribe, store.get)
  const { bots } = useBotList()
  const gone = name !== MAIN_BOT && bots !== null && bots.length > 0 && !bots.some((b) => b.name === name)
  // It may only have another name by now.
  useEffect(() => {
    if (gone) void store.refresh()
  }, [gone, store])
  return gone ? MAIN_BOT : name
}

/** Rejects when it could not be stored. */
export const setPrimaryBot = (name: string): Promise<void> => storeOf(window.nisso).choose(name)

/** A host that will not let this machine in again by itself. One that is only away keeps its place. */
const LOST: ReadonlySet<ConnectionView['state']> = new Set(['joining', 'ended', 'expired', 'tooOld', 'stranger'])

/** The hosts whose bots can be the default of new conversations. */
export const lendingHosts = (list: readonly ConnectionView[]): ConnectionView[] => list.filter((c) => !LOST.has(c.state) && c.bots.length > 0)

/** The bot of the new-conversation button: the lent one the owner chose while it is still lent, else the primary bot. */
export function useNewChatBot(): string {
  const store = storeOf(window.nisso)
  const primary = usePrimaryBot()
  const lent = useSyncExternalStore(store.subscribe, store.getLent)
  const { list } = useGuestConnections()
  const at = lent ? parseRemote(lent) : null
  return at && lendingHosts(list).some((c) => c.id === at.connection && c.bots.some((b) => b.share === at.id)) ? lent : primary
}

/** An own bot (it becomes the primary one) or a lent one. Rejects when it could not be stored. */
export const setNewChatBot = (id: string): Promise<void> => {
  const at = parseRemote(id)
  return at ? storeOf(window.nisso).chooseLent(at.connection, at.id) : setPrimaryBot(id)
}
