import { translateLive, type ErrorT } from './i18n/errors'
import { STUCK_KIND_KEY, itemSummary, itemTitle, type InboxItem } from './inbox'
import { splitHeadline } from './owner-text'

/** The diagnosis of a stuck item in the live UI language; '' for a kind we have no words for (never the generic fallback). */
const stuckLabel = (i: InboxItem): string => (i.kind === 'stuck' && i.stuck ? (STUCK_KIND_KEY[i.stuck.kind] ? translateLive(STUCK_KIND_KEY[i.stuck.kind]) : '') : '')

const isCron = (i: InboxItem): boolean => i.kind === 'cron' || !!i.jobId || i.who === 'cron'

/** The reason verb of a row: why the item is in front of the user. */
export function reasonOf(i: InboxItem, t: ErrorT = translateLive): string {
  switch (i.kind) {
    case 'ask':
      return t(i.ask?.expectsAnswer ? 'inbox.reason.askQuestion' : 'inbox.reason.askInfo')
    case 'blocked':
      return t('inbox.reason.askQuestion')
    case 'chat-approval':
      return t(i.request?.method === 'clarify' ? 'inbox.reason.askQuestion' : 'inbox.reason.approval')
    case 'approval':
      return t('inbox.reason.approval')
    case 'stuck':
      return t('inbox.reason.stuck')
    case 'failed':
      return t('inbox.reason.failed')
    case 'done':
      return t('inbox.reason.done')
    case 'cron':
      return t('inbox.reason.cron')
    case 'skill':
      return t('inbox.reason.skill')
    case 'app':
      return t('inbox.reason.app')
    case 'takeover':
      return t('inbox.reason.takeover')
    case 'engine':
      return t('inbox.reason.engine')
    case 'homebase':
      return t('homebase.reason')
    case 'guest-join':
      return t('inbox.reason.guestJoin')
    case 'project':
      return t('inbox.reason.project')
    case 'cronMissed':
      return t('inbox.reason.cronMissed')
    case 'notice':
      return t('inbox.reason.notice')
  }
}

/** Letters in a row's line. */
const ROW = 140

/** One-line summary text (cron output headers and markdown noise stripped), at most 140 characters. */
function clean(text: string): string {
  return text
    .replace(/^#\s*Cron Job:.*$/m, '')
    .replace(/\*\*[^*]+:\*\*[^\n]*/g, '')
    .replace(/[#*`>_[\]]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, ROW)
}

const lines = (s: string): string[] => s.split('\n').filter((l) => clean(l))
const firstLine = (s: string): string => clean(lines(s)[0] ?? '')
const restLines = (s: string): string => clean(lines(s).slice(1).join('\n'))
/** The headline of a long first line (its first sentence written for the owner), not its first 140 letters. */
const headLine = (s: string): string => clean(splitHeadline(lines(s)[0] ?? '', ROW).head)

const isQuestion = (i: InboxItem): boolean => (i.kind === 'ask' && !!i.ask?.expectsAnswer) || (i.kind === 'chat-approval' && i.request?.method === 'clarify')

/** The item's own title, unless it is empty or only an id (a failed task lookup, a nameless cron job). */
function ownTitle(i: InboxItem): string {
  const raw = (itemTitle(i) ?? '').trim()
  return raw && raw !== i.taskId && raw !== i.jobId && raw !== i.runId ? clean(raw) : ''
}

/**
 * What the item is about, on one line, like a mail subject: the question, else the task / job / session
 * title, else the first line of its message. Never a generic kind label.
 */
export function subjectOf(i: InboxItem): string {
  if (i.kind === 'ask' && i.ask?.question) return headLine(i.ask.question)
  if (i.kind === 'chat-approval' && i.request?.method === 'clarify') {
    const q = i.request.questions?.[0]?.question
    if (q) return firstLine(q)
  }
  if (i.kind === 'skill' && i.skill?.name) return i.skill.name
  return ownTitle(i) || firstLine(itemSummary(i) ?? '') || stuckLabel(i) || firstLine(i.stuck?.detail ?? '') || (itemTitle(i) ?? '').trim() || i.taskId || i.jobId || ''
}

/** The message line under the subject (the bot's summary, the block reason, the error…); null when it would repeat the subject. */
export function previewOf(i: InboxItem): string | null {
  let text = ''
  if (i.kind === 'ask' && i.ask?.question) text = i.ask.options?.length ? '' : restLines(i.ask.question)
  else if (isQuestion(i)) text = ''
  else if (i.kind === 'stuck' && i.stuck) {
    const label = stuckLabel(i)
    text = !label || subjectOf(i) === label ? clean(i.stuck.detail ?? '') : [label, clean(i.stuck.detail ?? '')].filter(Boolean).join(': ')
  }
  else if (i.kind === 'skill' && i.skill) text = translateLive(i.skill.action === 'created' ? 'inbox.skill.created' : 'inbox.skill.updated')
  else if (i.kind === 'blocked') text = clean(splitHeadline(itemSummary(i) ?? '', ROW).head)
  else text = clean(itemSummary(i) ?? '')
  return text && text !== subjectOf(i) ? text : null
}

/** The options the user can pick from, "A / B (recommended)"; null when there are none. */
export function choicesOf(i: InboxItem): string | null {
  const opts: { label: string; recommended?: boolean }[] | undefined =
    i.ask?.options ?? (i.request?.method === 'clarify' ? i.request.questions?.[0]?.options : undefined)
  if (!opts?.length) return null
  return opts.map((o) => (o.recommended ? translateLive('inbox.recommended', { label: o.label }) : o.label)).join(' / ')
}

/** Display name of the sender; scheduled jobs have no bot profile. */
export function senderOf(i: InboxItem, nameOf: (n: string) => string, t: ErrorT = translateLive): string {
  if (i.kind === 'engine') return t('inbox.sender.engine')
  if (i.kind === 'notice' || i.kind === 'homebase') return t('inbox.sender.notice')
  if (i.kind === 'guest-join') return i.who
  if (i.guest) return `${i.guest.name} · ${i.guest.bot}`
  return isCron(i) ? t('inbox.sender.cron') : (i.machine?.bot ?? nameOf(i.who))
}

