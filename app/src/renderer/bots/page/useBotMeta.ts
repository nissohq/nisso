import { useEffect, useMemo, useState } from 'react'
import type { BotLifecycle } from '../../../shared/bots'
import { botGroup, type BotGroup } from '../../../shared/bots'
import type { BotStatus } from '../../../shared/home'
import { countsTowardBadge } from '../../../shared/inbox'
import { useBotLifecycle, useBotList } from '../../hooks/useBotNames'
import { useInbox } from '../../hooks/useInbox'
import { firstSentence } from '../../shell/useSidebarBots'
import { relativeTime } from '../../ui/relativeTime'
import { liveLang, translateLive as tr } from '../../../shared/i18n/errors'
import { hhmm, shortDate } from '../../cron/dateLabels'
import { botLabel } from '../../../shared/main-bot'

const POLL_MS = 15_000

/** App lifecycle (paused, gateway) of every bot; unknown (failed or old main) = empty map. The one shared store
 * (`useBotLifecycle`), so the list, sidebar, header and overview never disagree. */
export function useLifecycleMap(): { map: Record<string, BotLifecycle>; reload: () => void } {
  const { life, refresh } = useBotLifecycle(POLL_MS)
  const map = useMemo(() => Object.fromEntries(life), [life])
  return { map, reload: () => void refresh() }
}

export interface BotMeta {
  name: string
  displayName: string
  role: string
  state: BotStatus['state']
  group: BotGroup
  life: BotLifecycle | undefined
  statusText: string
  waiting: number
  known: boolean
  loaded: boolean
  /** The bot list could not be read at all (offline at first load): not the same as "no such bot". */
  unavailable: boolean
}

const dateShort = (ms: number) => `${shortDate(ms, liveLang())} ${hhmm(ms, liveLang())}`

export function statusLine(group: BotGroup, b: BotStatus | undefined, life: BotLifecycle | undefined): string {
  const last = b?.lastActive ? tr('bots.row.lastRan', { when: relativeTime(b.lastActive) }) : tr('bots.row.neverRan')
  const ago = b?.lastActive ? ` · ${relativeTime(b.lastActive)}` : ''
  if (group === 'paused') return life?.pausedAt ? tr('bots.row.pausedSince', { when: dateShort(life.pausedAt) }) : tr('bots.group.paused')
  if (group === 'working') return `${tr('bots.row.workingOn', { task: b?.task || tr('bots.row.onTask') })}${ago}`
  if (group === 'stuck') return `${b?.task ? tr('bots.row.stuckOn', { task: b.task }) : tr('bots.group.stuck')}${ago}`
  if (group === 'asleep') return tr('bots.row.asleep', { last })
  return tr('bots.row.idle', { last })
}

/** Everything the page header and nav need to know about one bot. */
export function useBotMeta(name: string, lifeMap: Record<string, BotLifecycle>): BotMeta {
  const list = useBotList(POLL_MS)
  const items = useInbox()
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
  }, [name])
  return useMemo(() => {
    const b = list.bots?.find((x) => x.name === name)
    const life = lifeMap[name]
    const state = b?.state ?? 'idle'
    const group = botGroup(state, life)
    const now = Math.floor(Date.now() / 1000)
    const waiting = items.filter((i) => i.who === name && countsTowardBadge(i, now)).length
    return {
      name,
      displayName: botLabel(name, b?.displayName),
      role: roles[name] ?? '',
      state,
      group,
      life,
      statusText: statusLine(group, b, life),
      waiting,
      known: !!b,
      loaded: list.bots !== null || list.failed,
      unavailable: list.bots === null && list.failed
    }
  }, [list.bots, list.failed, items, lifeMap, name, roles])
}
