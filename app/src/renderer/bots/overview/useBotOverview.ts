import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { BotOverview } from '../../../shared/bots'
import { adminErrorCode, adminErrorText } from '../../../shared/admin'
import { countsTowardBadge } from '../../../shared/inbox'
import { useJustCreated } from '../create/CreatedBanner'
import { LIFECYCLE_EVENT, useBotLifecycle, useBotList } from '../../hooks/useBotNames'
import { deriveOverview, type OverviewInput } from './deriveOverview'

export interface BotOverviewState {
  data: BotOverview | null
  loading: boolean
  failed: boolean
  /** How many conversations the bot has (the first page: 50 = "50 or more"); null = unknown. */
  sessionCount: number | null
  /** Tokens per day over the last 7 days (the panel's bars); empty when unknown. */
  daily: number[]
  reload(): void
}

const POLL_MS = 15_000

type Raw = Omit<OverviewInput, 'bot' | 'life' | 'nowMs'> & { sessionCount: number | null; daily: number[] }

const ok = <T,>(r: PromiseSettledResult<T>): T | null => (r.status === 'fulfilled' ? r.value : null)

/** A source the server has nothing for (404 on a fresh profile) is empty data, not a failure. */
const soft = <T,>(r: PromiseSettledResult<T>, empty: T): T | null => {
  if (r.status === 'fulfilled') return r.value
  const e = r.reason
  return adminErrorCode(e) === 'notfound' || /\b404\b/.test(adminErrorText(e)) ? empty : null
}

async function loadRaw(name: string): Promise<{ raw: Raw; allFailed: boolean }> {
  const api = window.nisso
  const call = <T,>(fn: (() => Promise<T>) | undefined): Promise<T> => (fn ? Promise.resolve().then(fn) : Promise.reject(new Error('unavailable')))
  const r = await Promise.allSettled([
    call(() => api.inbox() as Promise<unknown>),
    call(() => api.cronJobs(name)),
    call(() => api.adminSkills(name)),
    call(() => api.adminMessagingPlatforms(name)),
    call(() => api.adminMcpServers(name)),
    call(() => api.adminToolsets(name)),
    call(() => api.adminEnvKeys(name)),
    call(() => api.allowlistGet(name)),
    call(() => api.usage(7)),
    call(() => api.sessions({ profile: name })),
    call(() => api.adminSoul(name)),
    call(() => api.adminProfiles())
  ])
  const inbox = ok(r[0]) as import('../../../shared/inbox').InboxItem[] | null
  const nowS = Math.floor(Date.now() / 1000)
  const usageAll = ok(r[8])
  const sessions = soft(r[9], [])
  const soul = soft(r[10], { content: '', exists: false })
  const profile = ok(r[11])?.find((p) => p.name === name)
  // A bot that has not run this week has no usage row: zero, not missing.
  const usage = usageAll ? (usageAll.find((u) => u.profile === name) ?? { profile: name, sessions: 0, toolCalls: 0, tokens: 0, costUsd: 0, daily: [] }) : null
  const raw: Raw = {
    waiting: Array.isArray(inbox) ? inbox.filter((i) => i.who === name && countsTowardBadge(i, nowS)) : null,
    cron: soft(r[1], []),
    skills: soft(r[2], []),
    platforms: soft(r[3], []),
    mcp: soft(r[4], []),
    toolsets: soft(r[5], []),
    keys: soft(r[6], []),
    allowlist: soft(r[7], []),
    usage,
    sessions: Array.isArray(sessions) ? sessions : null,
    soul: soul ? (soul.exists ? soul.content : '') : null,
    profile: profile ? { description: profile.description, model: profile.model } : null,
    sessionCount: Array.isArray(sessions) ? sessions.length : null,
    daily: usage?.daily?.map((d) => d.tokens) ?? []
  }
  return { raw, allFailed: r.every((x) => x.status === 'rejected') }
}

/**
 * Everything the bot's overview shows, from the existing read calls in parallel (`Promise.allSettled`: one
 * failing source only marks the overview partial). Refreshes every 15 s while the window is visible; an answer
 * for a name that is no longer asked for is dropped.
 */
export function useBotOverview(name: string): BotOverviewState {
  const list = useBotList()
  const { life } = useBotLifecycle(0)
  const [raw, setRaw] = useState<{ name: string; raw: Raw } | null>(null)
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const current = useRef(name)
  current.current = name

  const load = useCallback(async () => {
    const asked = name
    const res = await loadRaw(asked)
    if (current.current !== asked) return // stale: the user moved on to another bot
    setRaw({ name: asked, raw: res.raw })
    setFailed(res.allFailed)
    setLoading(false)
  }, [name])

  useEffect(() => {
    setLoading(true)
    setFailed(false)
    void load()
    const t = setInterval(() => {
      if (document.visibilityState !== 'hidden') void load()
    }, POLL_MS)
    // Pause / resume / delete / create elsewhere: re-read at once.
    const onLife = () => void load()
    window.addEventListener(LIFECYCLE_EVENT, onLife)
    return () => {
      clearInterval(t)
      window.removeEventListener(LIFECYCLE_EVENT, onLife)
    }
  }, [load])

  const bot = list.bots?.find((b) => b.name === name)
  const fresh = !!useJustCreated(name)
  const data = useMemo<BotOverview | null>(() => {
    if (!raw || raw.name !== name || !bot) return null
    const { sessionCount: _count, daily: _daily, ...rest } = raw.raw
    return deriveOverview({ ...rest, bot, life: life.get(name), justCreated: fresh })
  }, [raw, name, bot, life, fresh])

  return { data, loading: loading || (raw?.name === name && !bot && list.bots === null), failed, sessionCount: raw?.name === name ? raw.raw.sessionCount : null, daily: raw?.name === name ? raw.raw.daily : [], reload: () => void load() }
}
