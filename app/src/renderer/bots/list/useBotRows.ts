import { useEffect, useMemo, useRef, useState } from 'react'
import { botGroup } from '../../../shared/bots'
import { countsTowardBadge } from '../../../shared/inbox'
import { useInbox } from '../../hooks/useInbox'
import { useBotLifecycle, useBotList } from '../../hooks/useBotNames'
import { firstSentence, useSidebarBots } from '../../shell/useSidebarBots'
import { EMPTY_META, type BotMeta, type BotRowData } from './botRows'

const POLL_MS = 15_000
const META_MS = 60_000

/** Model, channels, routines, weekly cost and last conversation per bot: existing calls, each source optional. */
function useBotMeta(names: string[]): Record<string, BotMeta> {
  const [meta, setMeta] = useState<Record<string, BotMeta>>({})
  const key = names.join('|')
  const namesRef = useRef(names)
  namesRef.current = names
  useEffect(() => {
    let live = true
    const api = window.nisso
    const load = async () => {
      const ns = namesRef.current
      if (ns.length === 0) return
      const [profiles, usage, jobs] = await Promise.allSettled([api.adminProfiles?.(), api.usage?.(7), api.cronJobs?.('all')])
      const per = await Promise.all(
        ns.map(async (n) => {
          const [pl, ss] = await Promise.allSettled([api.adminMessagingPlatforms?.(n), api.sessions?.({ profile: n })])
          return [n, pl, ss] as const
        })
      )
      if (!live) return
      const next: Record<string, BotMeta> = {}
      for (const [n, pl, ss] of per) {
        const p = profiles.status === 'fulfilled' ? profiles.value?.find((x) => x.name === n) : undefined
        const u = usage.status === 'fulfilled' ? usage.value?.find((x) => x.profile === n) : undefined
        const platforms = pl.status === 'fulfilled' && Array.isArray(pl.value) ? pl.value : null
        const sessions = ss.status === 'fulfilled' && Array.isArray(ss.value) ? ss.value : null
        next[n] = {
          role: firstSentence(p?.description),
          model: p?.model ?? null,
          channels: platforms ? platforms.filter((x) => x.enabled && x.configured).map((x) => x.name) : null,
          cron: jobs.status === 'fulfilled' && Array.isArray(jobs.value) ? jobs.value.filter((j) => j.profile === n).length : null,
          cost: u && !u.failed && u.costUsd > 0 ? u.costUsd : null,
          lastSession: sessions && sessions.length ? Math.max(...sessions.map((s) => s.lastActive ?? 0)) || null : null
        }
      }
      setMeta(next)
    }
    void load()
    const t = setInterval(() => void load(), META_MS)
    return () => {
      live = false
      clearInterval(t)
    }
  }, [key])
  return meta
}

export interface BotRows {
  rows: BotRowData[]
  /** The status list has arrived at least once. */
  loaded: boolean
  failed: boolean
  /** Epoch ms of the last successful status list (for the offline bar). */
  lastOkAt: number | null
  retry(): void
  setBotHidden(name: string, hide: boolean): void
  hiddenLoaded: boolean
}

/** Everything the Bots list needs: statuses (shared store), pause state, hidden prefs, inbox counts and row meta. */
export function useBotRows(): BotRows {
  const list = useBotList(POLL_MS)
  const { life } = useBotLifecycle(POLL_MS)
  const items = useInbox()
  const side = useSidebarBots(items)
  const names = useMemo(() => side.all.map((b) => b.name), [side.all])
  const meta = useBotMeta(names)

  const waiting = useMemo(() => {
    const now = Math.floor(Date.now() / 1000)
    const m = new Map<string, number>()
    for (const i of items) if (countsTowardBadge(i, now)) m.set(i.who, (m.get(i.who) ?? 0) + 1)
    return m
  }, [items])

  const status = useMemo(() => new Map((list.bots ?? []).map((b) => [b.name, b])), [list.bots])
  const hiddenSet = useMemo(() => new Set(side.all.filter((b) => !side.bots.some((x) => x.name === b.name)).map((b) => b.name)), [side.all, side.bots])

  // The moment a healthy status list last arrived (the offline bar says "showing the last known state (14:02)").
  const lastOk = useRef<number | null>(null)
  const seen = useRef(list.bots)
  if (list.bots !== null && !list.failed && (seen.current !== list.bots || lastOk.current === null)) lastOk.current = Date.now()
  seen.current = list.bots

  const rows = useMemo<BotRowData[]>(
    () =>
      side.all.map((b) => {
        const s = status.get(b.name)
        const l = life.get(b.name)
        const state = s?.state ?? b.state
        return {
          name: b.name,
          displayName: b.displayName,
          state,
          group: botGroup(state, l),
          task: s?.task,
          lastActive: s?.lastActive,
          meta: { ...EMPTY_META, ...(meta[b.name] ?? {}), role: meta[b.name]?.role || b.role },
          waiting: waiting.get(b.name) ?? 0,
          hidden: hiddenSet.has(b.name),
          life: l
        }
      }),
    [side.all, status, life, meta, waiting, hiddenSet]
  )

  return {
    rows,
    loaded: list.bots !== null,
    failed: list.failed,
    lastOkAt: lastOk.current,
    retry: () => void list.refresh(),
    setBotHidden: side.setBotHidden,
    hiddenLoaded: side.loaded
  }
}
