import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { SessionListItem } from '../../shared/chat'
import type { BotStatus } from '../../shared/home'
import { countsTowardBadge, type InboxItem } from '../../shared/inbox'
import { useBotLifecycle, useBotList } from '../hooks/useBotNames'
import { unreadStore } from '../sessions/unread'
import { botLabel } from '../../shared/main-bot'

export interface SidebarBot {
  name: string
  displayName: string
  state: BotStatus['state']
  /** The bot has a inbox to-do (hidden or not). */
  waiting: boolean
  /** First sentence of the bot's description; '' when it has none. */
  role: string
  /** App-side pause (round 24): the dot turns amber. */
  paused: boolean
  /** The gateway is not running (and not paused): the dot turns grey. */
  asleep: boolean
}

/** First sentence of a description, one line. */
export function firstSentence(text: string | null | undefined): string {
  const t = (text ?? '').replace(/\s+/g, ' ').trim()
  const m = t.match(/^.*?[.!?](?=\s|$)/)
  return (m ? m[0] : t).trim()
}

export const SESSIONS_PER_BOT = 5
const PAGE = 50

/**
 * The sidebar's bot list: visible bots in the server's order, how many are hidden, and which bots have a inbox to-do.
 * `hiddenBots` lives in the app prefs (main process), so it survives a restart; a bot that is new is not in it,
 * so it shows up by default. Hiding only affects this list. `lifePollMs`: how often paused and asleep are read, 0: only on a change.
 */
export function useSidebarBots(items: InboxItem[], lifePollMs?: number) {
  const list = useBotList()
  const { life } = useBotLifecycle(lifePollMs)
  const [hidden, setHidden] = useState<string[]>([])
  const [prefsLoaded, setPrefsLoaded] = useState(false)
  const loadedRef = useRef(false)
  loadedRef.current = prefsLoaded
  const hiddenRef = useRef(hidden)
  hiddenRef.current = hidden

  useEffect(() => {
    let live = true
    void Promise.resolve()
      .then(() => window.nisso.getAppPrefs?.())
      .then((p) => {
        if (live && Array.isArray(p?.hiddenBots)) setHidden(p.hiddenBots)
      })
      .catch(() => {})
      .finally(() => live && setPrefsLoaded(true))
    // Hidden or shown in another window (the app's own, the edge tab).
    const off = window.nisso.onAppPrefs?.((p) => {
      if (!Array.isArray(p.hiddenBots)) return
      hiddenRef.current = p.hiddenBots
      setHidden(p.hiddenBots)
    })
    return () => {
      live = false
      off?.()
    }
  }, [])

  const [roles, setRoles] = useState<Record<string, string>>({})
  useEffect(() => {
    let live = true
    void Promise.resolve()
      .then(() => window.nisso.adminProfiles?.())
      .then((ps) => live && ps && setRoles(Object.fromEntries(ps.map((p) => [p.name, firstSentence(p.description)]))))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [])

  const waitingBy = useMemo(() => {
    const now = Math.floor(Date.now() / 1000)
    const s = new Set<string>()
    for (const i of items) if (countsTowardBadge(i, now)) s.add(i.who)
    return s
  }, [items])

  // The main agent (profile `default`) is a bot like the others: first in the list, hideable.
  const all = useMemo<SidebarBot[]>(() => {
    const mk = (b: BotStatus): SidebarBot => ({
      name: b.name,
      displayName: botLabel(b.name, b.displayName),
      state: b.state,
      waiting: waitingBy.has(b.name),
      role: roles[b.name] ?? '',
      paused: !!life.get(b.name)?.paused,
      asleep: life.get(b.name) ? !life.get(b.name)!.gatewayRunning && !life.get(b.name)!.paused : false
    })
    const src = list.bots
    if (src === null) return []
    const main = src.find((b) => b.name === 'default') ?? ({ name: 'default', displayName: botLabel('default'), state: 'idle' } as BotStatus)
    return [mk(main), ...src.filter((b) => b.name !== 'default').map(mk)]
  }, [list.bots, waitingBy, roles, life])
  const hiddenSet = useMemo(() => new Set(hidden), [hidden])
  const bots = useMemo(() => all.filter((b) => !hiddenSet.has(b.name)), [all, hiddenSet])
  const hiddenBots = useMemo(() => all.filter((b) => hiddenSet.has(b.name)), [all, hiddenSet])

  const setBotHidden = useCallback((name: string, hide: boolean) => {
    // Before the saved list is known a toggle would overwrite it with a partial one.
    if (!loadedRef.current) return
    const cur = hiddenRef.current
    const next = hide ? (cur.includes(name) ? cur : [...cur, name]) : cur.filter((n) => n !== name)
    hiddenRef.current = next
    setHidden(next)
    void Promise.resolve(window.nisso.setAppPrefs?.({ hiddenBots: next })).catch(() => {})
  }, [])

  return {
    loaded: prefsLoaded && list.bots !== null,
    all,
    bots,
    hiddenCount: hiddenBots.length,
    /** A hidden bot still has a to-do: the "N hidden bots" row shows a blue dot. */
    hiddenWaiting: hiddenBots.some((b) => b.waiting),
    setBotHidden
  }
}

/** The bot's most recent conversations (first page, newest first). `total` is the loaded count; `more` when a next page exists. */
export function useBotSessions(profile: string, enabled: boolean, reloadToken = 0) {
  const [rows, setRows] = useState<SessionListItem[] | null>(null)
  useEffect(() => {
    if (!enabled) return
    let live = true
    void Promise.resolve()
      .then(() => window.nisso.sessions({ profile, offset: 0 }))
      .then((r) => {
        if (!live) return
        const list = Array.isArray(r) ? r : []
        unreadStore().noteRows(list)
        setRows(list)
      })
      .catch(() => live && setRows([]))
    return () => {
      live = false
    }
  }, [profile, enabled, reloadToken])
  return {
    loaded: rows !== null,
    recent: (rows ?? []).slice(0, SESSIONS_PER_BOT),
    total: rows?.length ?? 0,
    more: (rows?.length ?? 0) >= PAGE
  }
}
