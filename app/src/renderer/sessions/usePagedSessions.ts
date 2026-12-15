import { useCallback, useEffect, useRef, useState } from 'react'
import type { SessionListItem } from '../../shared/chat'
import { loadPage } from './SessionList'
import { unreadStore } from './unread'

const PAGE = 50
/** A bot whose conversations are not ready yet is asked again this often. */
const WAIT_MS = 5_000

interface Loaded {
  /** Newest first. Null: not read yet. */
  rows: SessionListItem[] | null
  /** Some bot that can be read has older ones. */
  more: boolean
  isLoading: boolean
  /** Some bot is starting or busy. It is asked again by itself. */
  isWaiting: boolean
  /** Not every bot could be read the last time. */
  failed: boolean
}

interface OfBot {
  rows: SessionListItem[]
  pages: number
  /** This many pages were asked for. */
  wanted: number
  isDone: boolean
  state: 'ready' | 'waiting' | 'failed'
  /** The rows are from before a reload that did not get through: the next try starts from the first page. */
  isOld?: boolean
}

const FIRST: Loaded = { rows: null, more: false, isLoading: true, isWaiting: false, failed: false }
const NEW: OfBot = { rows: [], pages: 0, wanted: 1, isDone: false, state: 'ready' }

const hasMore = (b: OfBot): boolean => b.state === 'ready' && !b.isDone

async function readOn(profile: string, had: OfBot): Promise<OfBot> {
  const bot: OfBot = { ...had, rows: [...had.rows], state: 'ready' }
  try {
    while (bot.pages < bot.wanted && !bot.isDone) {
      const { sessions, state } = await loadPage({ profile, offset: bot.pages * PAGE })
      if (state !== 'ready') return { ...bot, state: 'waiting' }
      bot.rows.push(...sessions)
      bot.pages++
      bot.isDone = sessions.length < PAGE
    }
    return bot
  } catch {
    return { ...bot, state: 'failed' }
  }
}

/** Everything from the first page on. What was there stays until it can be read again. */
async function readAgain(profile: string, had: OfBot): Promise<OfBot> {
  const fresh = await readOn(profile, { ...NEW, wanted: had.wanted })
  return fresh.state === 'ready' || !had.rows.length ? fresh : { ...had, state: fresh.state, isOld: true }
}

/** The conversations of several bots, page by page. `key`: the names of the bots, joined with `|`; '' reads nothing. */
export function usePagedSessions(key: string): Loaded & { loadMore(): void; reload(): void } {
  const [state, setState] = useState<Loaded>(FIRST)
  const bots = useRef(new Map<string, OfBot>())
  const run = useRef(0)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)

  /** `more`: the next page of those that can be read; `waiting`: only those that were not ready; `all`: everything again. */
  const read = useCallback(async (what: 'all' | 'more' | 'waiting') => {
    const mine = ++run.current
    clearTimeout(timer.current)
    if (!key) return
    setState((s) => ({ ...s, isLoading: true }))
    const next = new Map<string, OfBot>()
    await Promise.all(
      key.split('|').map(async (profile) => {
        const had = bots.current.get(profile) ?? NEW
        next.set(profile, had)
        if (what === 'more' && hasMore(had)) next.set(profile, await readOn(profile, { ...had, wanted: had.pages + 1 }))
        if (what === 'waiting' && had.state === 'waiting') next.set(profile, await (had.isOld ? readAgain : readOn)(profile, had))
        if (what === 'all') next.set(profile, await readAgain(profile, had))
      })
    )
    if (mine !== run.current) return
    bots.current = next
    const all = [...next.values()]
    const rows = [...new Map(all.flatMap((b) => b.rows).map((r) => [`${r.profile}:${r.id}`, r])).values()].sort((a, b) => (b.lastActive ?? 0) - (a.lastActive ?? 0))
    unreadStore().noteRows(rows)
    const isWaiting = all.some((b) => b.state === 'waiting')
    setState({ rows: isWaiting && !rows.length ? null : rows, more: all.some(hasMore), isLoading: false, isWaiting, failed: all.some((b) => b.state === 'failed') })
    if (isWaiting) timer.current = setTimeout(() => void read('waiting'), WAIT_MS)
  }, [key])

  useEffect(() => {
    bots.current = new Map()
    setState(FIRST)
    void read('all')
    return () => {
      run.current++
      clearTimeout(timer.current)
    }
  }, [read])

  const loadMore = useCallback(() => void read('more'), [read])
  const reload = useCallback(() => void read('all'), [read])
  return { ...state, loadMore, reload }
}
