import type { TaskDetail } from './home'
import { isHumanCreator } from './inbox'
import { hasKnownExt } from './pathExt'
import { stripSignal } from './signals'
import { translateLive } from './i18n/errors'
import { APP_NAMES } from './coexist'

/** One message of a kanban task's conversation, as inbox shows it. */
export interface ThreadMsg {
  id: string
  /** profile, `nisso` (the user from the app), `user`/`dashboard` (a person) */
  author: string
  /** unix seconds */
  at: number
  text: string
  /** what the message is: a run's outcome or a question; none for a plain comment */
  label?: string
  /** written by the user */
  mine: boolean
}

const OUTCOME_KEY: Record<string, string> = {
  completed: 'home.thread.outcome.completed',
  review_requested: 'home.thread.outcome.review_requested',
  blocked: 'home.thread.outcome.blocked',
  crashed: 'home.thread.outcome.crashed',
  timed_out: 'home.thread.outcome.timed_out',
  gave_up: 'home.thread.outcome.gave_up'
}

const isMine = (author: string | null | undefined) => author === APP_NAMES.commentAuthor || isHumanCreator(author)
const num = (v: unknown, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d)

/**
 * A task as a conversation: the brief (what was asked, by whom) and, in time order, the comments, the runs'
 * hand-off summaries and the bot's questions (block reasons). The same text shows once.
 */
export function taskThread(d: TaskDetail): { brief: ThreadMsg | null; messages: ThreadMsg[] } {
  const t = d.task
  const body = (t.body ?? '').trim()
  const brief: ThreadMsg | null = body ? { id: 'brief', author: t.created_by ?? 'user', at: num(t.created_at), text: body, mine: isMine(t.created_by) } : null
  const assignee = t.assignee ?? ''
  const all: ThreadMsg[] = []
  for (const r of Array.isArray(d.runs) ? d.runs : []) {
    const summary = (r.summary ?? '').trim()
    const text = summary || ((r.outcome === 'crashed' || r.outcome === 'timed_out' || r.outcome === 'gave_up') ? (r.error ?? '').trim() : '')
    if (!text) continue
    const label = r.outcome && OUTCOME_KEY[r.outcome] ? translateLive(OUTCOME_KEY[r.outcome]) : undefined
    all.push({ id: `run:${r.id}`, author: r.profile ?? assignee, at: num(r.ended_at, num(r.started_at)), text, mine: false, ...(label ? { label } : {}) })
  }
  // Without runs (an older server) the latest summary or the result still says what the bot handed over.
  for (const extra of [t.latest_summary, t.result]) {
    const text = (extra ?? '').trim()
    if (text && !all.some((m) => m.text === text)) {
      all.push({ id: extra === t.latest_summary ? 'summary' : 'result', author: assignee, at: num(t.completed_at, num(t.created_at)), text, mine: false })
    }
  }
  for (const c of Array.isArray(d.comments) ? d.comments : []) {
    const text = (c.body ?? '').trim()
    if (text) all.push({ id: `c:${c.id}`, author: c.author, at: num(c.created_at), text, mine: isMine(c.author) })
  }
  for (const e of Array.isArray(d.events) ? d.events : []) {
    if (e.kind !== 'blocked' && e.kind !== 'block_loop_detected') continue
    const p = (e.payload && typeof e.payload === 'object' ? e.payload : {}) as Record<string, unknown>
    const reason = typeof p.reason === 'string' && p.reason !== 'initial_status' ? stripSignal(p.reason).trim() : ''
    if (reason) all.push({ id: `e:${e.id}`, author: assignee, at: num(e.created_at), text: reason, label: translateLive('home.thread.question'), mine: false })
  }
  all.sort((a, b) => a.at - b.at)
  const seen = new Set<string>(brief ? [brief.text] : [])
  const messages = all.filter((m) => (seen.has(m.text) ? false : (seen.add(m.text), true)))
  return { brief, messages }
}

const PATH = /(^|[\s(:,;])((?:~\/|\/Users\/)[^\s`()<>"']+)/g

/** Bare `~/…` and `/Users/…` file paths in a bot's text become inline code, which the pane opens as a file. */
export function linkifyPaths(text: string): string {
  // Odd parts are fenced blocks or code spans: left as they are.
  return text
    .split(/(```[\s\S]*?```|`[^`\n]*`)/)
    .map((part, i) =>
      i % 2
        ? part
        : part.replace(PATH, (all, pre: string, path: string) => {
            const clean = path.replace(/[.,;:!?]+$/, '')
            return hasKnownExt(clean) ? `${pre}\`${clean}\`${path.slice(clean.length)}` : all
          })
    )
    .join('')
}

/** "on behalf of <bot>" when a bot gave this task to another bot; null for the user's own tasks. */
export function onBehalfOf(item: { who: string; createdBy?: string }, nameOf: (profile: string) => string): string | null {
  const c = item.createdBy
  if (!c || isHumanCreator(c) || c === item.who) return null
  return translateLive('home.thread.onBehalf', { name: nameOf(c) })
}
