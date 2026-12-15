import type { TFunction } from 'i18next'
import type { Lang } from '../../shared/i18n'
import { formatDate, formatTime } from '../../shared/i18n/format'
import type { BoardCard } from '../kanban/Card'
import { columnLabel } from '../kanban/Board'

export type ListTab = 'active' | 'you' | 'done'

export const LIST_TABS: { id: ListTab; labelKey: string }[] = [
  { id: 'active', labelKey: 'tasks.tabs.active' },
  { id: 'you', labelKey: 'tasks.tabs.you' },
  { id: 'done', labelKey: 'tasks.tabs.done' }
]

/** Group order of the list view; statuses not named here come after `triage` and before `done`. */
const ORDER = ['review', 'blocked', 'running', 'ready', 'scheduled', 'todo', 'triage']

export function tabOf(c: BoardCard, tab: ListTab): boolean {
  if (tab === 'done') return c.status === 'done'
  if (tab === 'you') return c.status === 'review' || c.status === 'blocked'
  return c.status !== 'done'
}

export function tabCounts(cards: BoardCard[]): Record<ListTab, number> {
  return { active: cards.filter((c) => tabOf(c, 'active')).length, you: cards.filter((c) => tabOf(c, 'you')).length, done: cards.filter((c) => tabOf(c, 'done')).length }
}

export interface ListGroup {
  status: string
  label: string
  items: BoardCard[]
}

export function groupForList(cards: BoardCard[], tab: ListTab, t: TFunction): ListGroup[] {
  const shown = cards.filter((c) => tabOf(c, tab))
  const statuses = [...new Set(shown.map((c) => c.status))]
  const rank = (s: string) => {
    if (s === 'done') return 1000
    const i = ORDER.indexOf(s)
    return i >= 0 ? i : 100
  }
  return statuses
    .sort((a, b) => rank(a) - rank(b))
    .map((status) => ({ status, label: columnLabel(status, t), items: shown.filter((c) => c.status === status) }))
}

/** How long ago `ts` (unix seconds) was: just now, minutes, hours, yesterday, days, then a plain date. `since` = a "since ..." phrase reads better ("yesterday", a date). */
function ago(ts: number, nowMs: number, t: TFunction, lang: Lang): { text: string; now: boolean; since: boolean } {
  const sec = Math.max(0, nowMs / 1000 - ts)
  if (sec < 45) return { text: t('tasks.rel.now'), now: true, since: false }
  const min = Math.floor(sec / 60)
  if (min < 60) return { text: t('tasks.rel.minutes', { count: Math.max(1, min) }), now: false, since: false }
  const hours = Math.floor(sec / 3600)
  if (hours < 24) return { text: t('tasks.rel.hours', { count: hours }), now: false, since: false }
  const days = Math.floor(sec / 86400)
  if (days < 2) return { text: t('tasks.rel.yesterday'), now: false, since: true }
  if (days < 30) return { text: t('tasks.rel.days', { count: days }), now: false, since: false }
  return { text: formatDate(new Date(ts * 1000), lang, 'short'), now: false, since: true }
}

/** "done 1 h ago", "blocked since yesterday", "running 5 min", "yesterday"; empty when the board did not report the time. */
export function whenText(c: BoardCard, nowMs: number, t: TFunction, lang: Lang): string {
  const at = (ts?: number | null) => (ts ? ago(ts, nowMs, t, lang) : null)
  if (c.status === 'review' || c.status === 'done') {
    const r = at(c.completed_at)
    return r ? (c.status === 'review' ? t('tasks.when.doneAgo', { when: r.text }) : r.text) : ''
  }
  if (c.status === 'blocked') {
    const r = at(c.started_at ?? c.created_at)
    if (!r) return ''
    return r.since ? t('tasks.when.blockedSince', { when: r.text }) : t('tasks.when.blockedFor', { when: r.text })
  }
  if (c.status === 'running') {
    const r = at(c.started_at ?? c.created_at)
    return r ? (r.now ? t('tasks.when.justStarted') : t('tasks.when.runningFor', { when: r.text })) : ''
  }
  return at(c.created_at)?.text ?? ''
}

export function taskMeta(c: BoardCard, nowMs: number, t: TFunction, lang: Lang, nameOf: (n: string) => string = (n) => n): string {
  return [c.assignee ? nameOf(c.assignee) : null, c.project ? null : (c.boardName ?? c.board), whenText(c, nowMs, t, lang), c.comment_count > 0 ? t('tasks.meta.comments', { count: c.comment_count }) : ''].filter(Boolean).join(' · ')
}

export interface Need {
  text: string
  fix: string
  tone: 'warn' | 'bad'
}

/** The "needs you" line under a row: a finished task to check, or a blocked one to answer. */
export function needOf(c: BoardCard, t: TFunction): Need | null {
  if (c.status === 'review') return { text: t('tasks.need.review'), fix: t('tasks.need.reviewFix'), tone: 'warn' }
  if (c.status === 'blocked') {
    const reason = c.latest_summary?.split(/[.!?]\s|\n/)[0]?.replace(/[.!?]$/, '').trim()
    return { text: reason ? t('tasks.need.blockedWith', { reason }) : t('tasks.need.blocked'), fix: t('tasks.need.blockedFix'), tone: 'bad' }
  }
  return null
}

/** "today 9:02" for today, "dec. 8. 14:20" otherwise. `ts` is unix seconds. */
export function shortStamp(ts: number, nowMs: number, t: TFunction, lang: Lang): string {
  const d = new Date(ts * 1000)
  const now = new Date(nowMs)
  const time = formatTime(d, lang, 'numeric')
  if (d.toDateString() === now.toDateString()) return t('tasks.stamp.today', { time })
  return `${formatDate(d, lang, 'shortMonth')} ${time}`
}
