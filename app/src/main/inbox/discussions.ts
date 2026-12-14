import { join } from 'node:path'
import { discussionSubject, STRANDED_KEY, type InboxItem } from '../../shared/inbox'
import type { TaskDetail } from '../../shared/home'
import { NOT_FOUND, type ChatService } from '../chat/service'
import { StateFile } from '../state-file'
import { LocalizedError } from '../../shared/i18n/errors'
import { tMain } from '../i18n'
import { currentOwnerName } from '../prefs'
import { currentReplyLanguageLine, uiNames } from '../reply-language'
import { IDENTITY } from '../../shared/identity'

/** First line of every seed: marks the session as an app-started discussion. */
export const SEED_HEADER = `[${IDENTITY.productName} – discussion]`
const BODY_LIMIT = 2000
const COMMENT_LIMIT = 500
const LAST_COMMENTS = 5
/**
 * The seeded session stays open (the creator's viewer count) this long after the seed went in, so
 * its reply keeps streaming here and the embedded view's open shares the live session. Closing right
 * after submit would release it before `message.start` (running is still false) and drop its events.
 */
export const HANDOFF_MS = 60_000

export interface DiscussionRef {
  storedId: string
  profile: string
}

interface Entry extends DiscussionRef {
  createdAt: number
}

type Store = Record<string, Entry>

export interface DiscussionDeps {
  chat: Pick<ChatService, 'create' | 'submit' | 'open' | 'close'>
  taskDetail(board: string, id: string): Promise<TaskDetail>
  userData: string
  /** ms */
  now?: () => number
  handoffMs?: number
}

export { discussionSubject }

function trim(s: string | null | undefined, max: number): string {
  const t = (s ?? '').trim()
  return t.length > max ? `${t.slice(0, max)}…` : t
}

function day(s: number): string {
  return new Date(s * 1000).toISOString().slice(0, 10)
}

function blockReason(d: TaskDetail): string | null {
  const evs = Array.isArray(d.events) ? d.events : []
  for (let i = evs.length - 1; i >= 0; i--) {
    const e = evs[i]
    if (e?.kind !== 'blocked' && e?.kind !== 'block_loop_detected') continue
    const r = (e.payload as { reason?: unknown } | null | undefined)?.reason
    return typeof r === 'string' && r && r !== 'initial_status' ? r : null
  }
  return null
}

function latestRunSummary(d: TaskDetail): string | null {
  const runs = Array.isArray(d.runs) ? [...d.runs] : []
  runs.sort((a, b) => (a.ended_at ?? a.started_at ?? a.id) - (b.ended_at ?? b.started_at ?? b.id))
  for (let i = runs.length - 1; i >= 0; i--) {
    const s = runs[i].summary ?? runs[i].error
    if (s) return s
  }
  return d.task.latest_summary ?? null
}

export function taskSeed(detail: TaskDetail, board: string): string {
  const t = detail.task
  const reason = blockReason(detail)
  const run = latestRunSummary(detail)
  const comments = (Array.isArray(detail.comments) ? detail.comments : []).slice(-LAST_COMMENTS)
  const owner = currentOwnerName()
  const lines = [
    SEED_HEADER,
    '',
    `${owner} would like to discuss this kanban task with you from the "${uiNames.needsYou()}" view of ${IDENTITY.productName}. This is a discussion, do not do the task here: do not start the work, let's just talk the decision through.`,
    '',
    `Board: ${board}`,
    `Task: ${t.id} – ${t.title}`,
    `Status: ${t.status}${t.assignee ? ` · assignee: ${t.assignee}` : ''}`
  ]
  const body = trim(t.body, BODY_LIMIT)
  if (body) lines.push('', 'Description:', body)
  if (reason) lines.push('', 'Why it is stuck:', trim(reason, BODY_LIMIT))
  if (t.last_failure_error) lines.push('', 'Last error:', trim(t.last_failure_error, BODY_LIMIT))
  if (run) lines.push('', 'Summary of the latest run:', trim(run, BODY_LIMIT))
  if (comments.length) {
    lines.push('', `Last ${comments.length} comments:`)
    for (const c of comments) lines.push(`- ${c.author}: ${trim(c.body, COMMENT_LIMIT)}`)
  }
  lines.push(
    '',
    'Once we have agreed, record the decision on the task:',
    `hermes kanban --board ${board} comment ${t.id} "<decision>"`,
    'The decision text must not contain a double quote ("), a $ sign or a backtick (`), so that the command stays safe (or put it in single quotes).',
    'If the task is blocked, unblock it afterwards:',
    `hermes kanban --board ${board} unblock ${t.id}`,
    '',
    `In your first reply, briefly sum up where things stand, and ask ${owner} what they would like.`,
    '',
    currentReplyLanguageLine()
  )
  return lines.join('\n')
}

/** Seed of a discussion about a question asked without a task. */
export function askSeed(question: string): string {
  return `${currentOwnerName()} would like to talk with you about your question.\n\nYour question: ${question}\n\n${currentReplyLanguageLine()}`
}

/** The folded dispatcher item: the engine (the orchestrator, owner of the queue) finds out why the tasks never start. */
export function strandedSeed(item: InboxItem): string {
  const tasks = item.stuck?.tasks ?? []
  const owner = currentOwnerName()
  const lines = [
    SEED_HEADER,
    '',
    `${owner} would like to talk with you from the "${uiNames.needsYou()}" view of ${IDENTITY.productName}: ${tasks.length} kanban tasks have been in the \`ready\` state for a long time, but the dispatcher is not starting any of them.`,
    '',
    'The tasks (board · id · assignee · title):'
  ]
  for (const t of tasks) lines.push(`- ${t.board} · ${t.id} · ${t.assignee ?? 'no assignee'} · ${trim(t.title, 160)}`)
  lines.push(
    '',
    `Find out what the cause is (for example \`hermes kanban diagnostics\`, the dispatcher's settings, whether the assigned profiles exist and are running), and explain it to ${owner} in simple terms.`,
    `Do not change any setting, and do not archive or hand over any task, until ${owner} has agreed.`,
    '',
    `In your first reply, briefly say what you found, and suggest a fix.`,
    '',
    currentReplyLanguageLine()
  )
  return lines.join('\n')
}

/** A failed cron run, talked over with the job's bot. */
export function cronSeed(item: InboxItem): string {
  const owner = currentOwnerName()
  const lines = [
    SEED_HEADER,
    '',
    `${owner} would like to talk with you from the "${uiNames.needsYou()}" view of ${IDENTITY.productName} about a scheduled job of yours that ended with an error. This is a discussion: do not run the job again now, just talk it through.`,
    '',
    `Scheduled job: ${item.title} (${item.jobId})`,
    `Run: ${item.runId}${item.escalated ? ' · the last two runs also failed' : ''}`
  ]
  const out = trim(item.summary, BODY_LIMIT)
  if (out) lines.push('', 'Output of the run:', out)
  lines.push('', 'In your first reply, briefly say what the cause of the error might have been, and what you suggest.', '', currentReplyLanguageLine())
  return lines.join('\n')
}

/** One seeded chat session per task (userData/discussions.json), reused while it still opens. */
export class DiscussionService {
  private readonly file: StateFile
  private readonly inflight = new Map<string, Promise<DiscussionRef>>()

  constructor(private readonly deps: DiscussionDeps) {
    this.file = new StateFile(join(deps.userData, 'discussions.json'))
  }

  open(item: InboxItem): Promise<DiscussionRef> {
    if (item.kind === 'chat-approval') {
      if (!item.sessionId) return Promise.reject(new LocalizedError('inbox.noConversation'))
      return Promise.resolve({ storedId: item.sessionId, profile: item.who })
    }
    const subject = discussionSubject(item)
    if (!subject) return Promise.reject(new LocalizedError('inbox.noDiscussion'))
    let p = this.inflight.get(subject)
    if (!p) {
      const created = this.doOpen(subject, item).finally(() => {
        if (this.inflight.get(subject) === created) this.inflight.delete(subject)
      })
      this.inflight.set(subject, created)
      p = created
    }
    return p
  }

  private async doOpen(subject: string, item: InboxItem): Promise<DiscussionRef> {
    const { chat } = this.deps
    const known = this.file.read<Store>({})[subject]
    if (known?.storedId && known.profile) {
      try {
        await chat.open(known.storedId, known.profile)
        chat.close(known.storedId)
        return { storedId: known.storedId, profile: known.profile }
      } catch (e) {
        // Only a session the server no longer has gets replaced; a transient failure (gateway down,
        // resume timeout) keeps the mapping and reaches the UI as its readable message.
        if (!(e instanceof Error && e.message === NOT_FOUND)) throw e
      }
    }
    const { profile, title, seed } = await this.seedFor(item)
    const opened = await chat.create(profile, tMain('home.discuss.tabTitle', { title }))
    const storedId = opened.storedId
    try {
      await chat.submit(storedId, seed)
    } catch (e) {
      chat.close(storedId)
      throw e
    }
    const store = this.file.read<Store>({})
    store[subject] = { storedId, profile, createdAt: (this.deps.now ?? Date.now)() }
    this.file.write(store)
    // Hand-off, not an immediate close: see HANDOFF_MS.
    const timer = setTimeout(() => chat.close(storedId), this.deps.handoffMs ?? HANDOFF_MS)
    timer.unref?.()
    return { storedId, profile }
  }

  private async seedFor(item: InboxItem): Promise<{ profile: string; title: string; seed: string }> {
    if (item.key === STRANDED_KEY) return { profile: 'default', title: item.title, seed: strandedSeed(item) }
    if (item.kind === 'failed' && item.jobId && !item.taskId) return { profile: item.cronProfile || 'default', title: item.title, seed: cronSeed(item) }
    if (item.kind === 'ask') {
      const ask = item.ask
      if (!ask) throw new LocalizedError('inbox.noDiscussion')
      if (ask.profile === 'unknown') throw new LocalizedError('inbox.unknownBot')
      if (!ask.taskId || !ask.board) {
        return { profile: ask.profile, title: item.title, seed: askSeed(ask.question) }
      }
    }
    const board = (item.kind === 'ask' ? item.ask?.board : item.board) as string
    const taskId = (item.kind === 'ask' ? item.ask?.taskId : item.taskId) as string
    const detail = await this.deps.taskDetail(board, taskId)
    return {
      profile: detail.task.assignee || item.who,
      title: detail.task.title || item.title,
      seed: taskSeed(detail, board)
    }
  }
}
