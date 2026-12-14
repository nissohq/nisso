import { BOT_GROUP_ORDER, type BotGroup, type BotLifecycle } from '../../../shared/bots'
import type { BotStatus } from '../../../shared/home'
import { relativeTime } from '../../ui/relativeTime'
import { dayLabel } from '../overview/deriveOverview'
import { liveLang, translateLive as tr } from '../../../shared/i18n/errors'
import { formatNumber } from '../../../shared/i18n/format'

/** What the list shows about one bot besides its status (all optional: a source that failed leaves a hole). */
export interface BotMeta {
  role: string
  model: string | null
  /** Enabled channel names; null = unknown. */
  channels: string[] | null
  cron: number | null
  /** USD over the last 7 days; null = unknown or none. */
  cost: number | null
  /** unix s of the newest conversation; null = none/unknown. */
  lastSession: number | null
}

export interface BotRowData {
  name: string
  displayName: string
  state: BotStatus['state']
  group: BotGroup
  task?: string
  lastActive?: number
  meta: BotMeta
  waiting: number
  hidden: boolean
  life: BotLifecycle | undefined
}

export type StatusTone = 'working' | 'stuck' | 'idle' | 'asleep' | 'paused'

export const EMPTY_META: BotMeta = { role: '', model: null, channels: null, cron: null, cost: null, lastSession: null }

const usd = (n: number): string => `$${formatNumber(n, liveLang(), { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

/** "claude-sonnet-5 · Telegram, Slack · 2 scheduled · $5.80 this week" (unknown parts are left out). */
export function metaLine(m: BotMeta): string {
  const parts: string[] = []
  if (m.model) parts.push(m.model)
  if (m.channels) parts.push(m.channels.length ? m.channels.join(', ') : tr('bots.row.noChannel'))
  if (m.cron !== null) parts.push(m.cron ? tr('bots.row.cron', { count: m.cron }) : tr('bots.row.noCron'))
  if (m.cost !== null) parts.push(tr('bots.row.costWeek', { cost: usd(m.cost) }))
  return parts.join(' · ')
}

/** The coloured state line of a row (and the bot page header), without the "Last: " prefix of the offline view. */
export function statusLine(b: Pick<BotRowData, 'group' | 'task' | 'lastActive' | 'meta' | 'life'>, nowMs = Date.now()): { text: string; tone: StatusTone } {
  const last = b.lastActive ?? b.meta.lastSession
  const lastText = last ? tr('bots.row.lastRan', { when: relativeTime(last, nowMs) }) : tr('bots.row.neverRan')
  switch (b.group) {
    case 'paused':
      return { text: b.life?.pausedAt ? tr('bots.row.pausedSince', { when: dayLabel(b.life.pausedAt / 1000, nowMs) }) : tr('bots.group.paused'), tone: 'paused' }
    case 'stuck':
      return { text: b.task ? tr('bots.row.stuckOn', { task: b.task }) : tr('bots.group.stuck'), tone: 'stuck' }
    case 'working':
      return { text: `${b.task ? tr('bots.row.workingOn', { task: b.task }) : tr('bots.group.working')}${b.lastActive ? ` · ${relativeTime(b.lastActive, nowMs)}` : ''}`, tone: 'working' }
    case 'asleep':
      return { text: tr('bots.row.asleep', { last: lastText }), tone: 'asleep' }
    default:
      return { text: tr('bots.row.idle', { last: lastText }), tone: 'idle' }
  }
}

export type BotFilter = 'all' | 'working' | 'stuck' | 'waiting'

export function passesFilter(b: BotRowData, f: BotFilter): boolean {
  if (f === 'all') return true
  if (f === 'waiting') return b.waiting > 0
  return b.group === f
}

export function matchesSearch(b: BotRowData, q: string, nowMs = Date.now()): boolean {
  const n = q.trim().toLowerCase()
  if (!n) return true
  return [b.displayName, b.name, b.meta.role, b.task ?? '', statusLine(b, nowMs).text].some((t) => t.toLowerCase().includes(n))
}

/** Groups in `BOT_GROUP_ORDER`, empty ones dropped; the default bot first in its group, the rest keep the server order. */
export function groupRows(rows: BotRowData[]): { group: BotGroup; rows: BotRowData[] }[] {
  return BOT_GROUP_ORDER.map((g) => ({
    group: g,
    rows: rows.filter((r) => r.group === g).sort((a, b) => Number(b.name === 'default') - Number(a.name === 'default'))
  })).filter((g) => g.rows.length > 0)
}
