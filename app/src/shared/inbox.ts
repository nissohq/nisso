import { translateLive } from './i18n/errors'
import type { AskedPart } from './asked'
import type { Signal } from './signals'
import type { TakeoverRequest } from './browser'
import type { ProjectProposal } from './projects'

export type InboxKind = 'approval' | 'blocked' | 'failed' | 'done' | 'cron' | 'chat-approval' | 'stuck' | 'ask' | 'skill' | 'app' | 'takeover' | 'engine' | 'homebase' | 'guest-join' | 'project' | 'cronMissed' | 'notice'

export interface ChatRequestInfo {
  /** 'approval' | 'clarify' */
  method: string
  /** approval: subset of 'once' | 'session' | 'always' | 'deny' */
  choices?: string[]
  /** approval of a guest's: what it allows. `cut`: only its beginning, so it is not allowed here; `hidden`: the engine masked some of it */
  asked?: AskedPart[]
  cut?: boolean
  hidden?: boolean
  /** It cannot be allowed, as that would not be for this once only. Says more than `hidden`. */
  refuseOnly?: boolean
  questions?: { id: string; question: string; options?: { label: string; description?: string }[]; multiSelect?: boolean }[]
}

export interface AskInfo {
  askId: string
  question: string
  /** What is missing and why the answer matters; absent on questions from before it was asked for, and on messages */
  why?: string
  /** Where the owner reads the rest: a file path or an address */
  details?: string
  options?: { label: string; description?: string; recommended?: boolean }[]
  multiSelect?: boolean
  /** false = message_owner (information only) */
  expectsAnswer: boolean
  profile: string
  taskId?: string
  board?: string
  /** It took the place of a question that waited in triage, so its answer moves the task from there */
  triage?: true
}

export interface StuckInfo {
  kind: string
  severity: 'warning' | 'error' | 'critical'
  detail: string
  status: string
  more: number
  /** The folded "does not start" item: every task the dispatcher leaves in `ready`, one row each in the detail. */
  tasks?: StrandedTask[]
}

export interface StrandedTask {
  id: string
  board: string
  title: string
  assignee: string | null
}

/** The one item that stands for every task the dispatcher never starts (no task of its own). */
export const STRANDED_KEY = 'stuck:system:stranded'

export interface InboxItem {
  /** `kanban:<board>:<task_id>`, `cron:<job_id>:<run_id>` or `chat:<stored session id>:<request id>` */
  key: string
  kind: InboxKind
  /** The (Hungarian, for old clients and the stored file) display title. */
  title: string
  /** App-made items: the translation key of the title; the UI shows `t(titleKey, titleParams)` and falls back to `title`. */
  titleKey?: string
  titleParams?: Record<string, string | number>
  /** assignee profile, the chat's profile, or 'cron' */
  who: string
  /** kanban: who created the task (`created_by`); a bot profile here means the user did not ask for it directly */
  createdBy?: string
  board?: string
  taskId?: string
  jobId?: string
  runId?: string
  /** chat-approval: the stored session id to open */
  sessionId?: string
  summary?: string
  /** App-made items: the translation key of the summary (shown live as `t(summaryKey, summaryParams)`); `summary`
   * keeps the Hungarian text for old clients and the stored file. */
  summaryKey?: string
  summaryParams?: Record<string, string | number>
  /** blocked: a signal block parsed from the block reason (missing key / access / 2FA code) */
  signal?: Signal
  /** unix seconds */
  at: number
  sourceEventId?: number
  /** kanban: the user already answered this task earlier; the bot came back with a new ask. `previous` is the typed
   * text, or BUTTON_REPLY when the answer was a button. */
  reply?: { previous: string; at: number }
  /** unix s, first time the item appeared; never moves on update */
  firstAt?: number
  snoozedUntil?: number | 'activity'
  remindedAt?: number
  /** `expired`: nobody took a browser over in time. Older versions closed questions with it too. */
  closed?: { at: number; reason: 'answered' | 'no-answer' | 'expired' | 'released' }
  /** chat-approval: the server request id for chatRespond */
  requestId?: string
  request?: ChatRequestInfo
  ask?: AskInfo
  stuck?: StuckInfo
  /** blocked: the kanban block kind (`needs_input` or `capability`); absent on legacy items */
  blockKind?: string
  /** blocked: a worker's question that the engine marked. Its block may have no kind, and the one over the limit is in triage.
   * ask: it took the place of such a question */
  question?: true
  /** blocked: the attempt that ended with the block, when the engine says it */
  attempt?: number
  /** failed cron: the job's profile, who the failure is talked over with */
  cronProfile?: string
  /** failed cron: the job's last 2 runs failed */
  escalated?: boolean
  /** skill (info item, never a to-do): the skill a bot created or changed; `who` is its profile */
  skill?: { name: string; action: 'created' | 'updated' }
  /** app (info item, never a to-do): a bot published a local web app (new slug or new version); `who` is its profile */
  app?: { slug: string; title: string; version: number }
  /** takeover: a bot's request_takeover (Browser "Take over"); `who` is its profile, `sessionId` the conversation */
  takeover?: TakeoverRequest
  /** The request came from a shared bot: the guest's name and the bot's. `id`: the guest's, when it is known. */
  guest?: { name: string; bot: string; id?: string }
  /** guest-join: the JoinRequest's id; `who` is the guest's name, `titleKey` GUEST_JOIN_TITLE */
  joinRequest?: string
  /** project: the id of the ProjectProposal that waits for the owner; `who` is the bot that proposes it */
  proposal?: string
  /**
   * cronMissed (spec 2026-12-18 decision 3): a job held here for its home on the other machine missed a run there. One
   * item per job (`cron-missed:<profile>/<uid>`); `due` (ms) is its latest missed run time, `home` the job's machine.
   */
  cronMissed?: { profile: string; uid: string; due: number; home: 'mac' | 'vps' }
  /** Of another machine of the owner, shown in this one's lists only (shared/machines-inbox.ts); `bot`: the name of `who`. */
  machine?: { id: string; kind: 'mac' | 'vps'; bot?: string }
}

/** notice (info item, never a to-do): something the app itself tells the owner once; `who` is NOTICE_WHO. */
export const NOTICE_WHO = 'nisso'

export const GUEST_JOIN_TITLE = 'inbox.guestJoin'
export const PROJECT_PROPOSAL_TITLE = 'inbox.projectProposal'

const PROPOSAL_KEY = 'project:'
/** The key of the item of a project that a bot proposed. */
export const proposalKey = (id: string): string => `${PROPOSAL_KEY}${id}`
/**
 * The to-do of a proposal, the same wherever it is made: the computer's inbox, or the phone that opens one decided
 * meanwhile. `title` is the title in the language it is stored in, `t` of PROJECT_PROPOSAL_TITLE with `{ name }`.
 */
export function proposalItem(p: Pick<ProjectProposal, 'id' | 'name' | 'profile' | 'description' | 'session' | 'at'>, title: string): InboxItem {
  return {
    key: proposalKey(p.id),
    kind: 'project',
    title,
    titleKey: PROJECT_PROPOSAL_TITLE,
    titleParams: { name: p.name },
    who: p.profile,
    ...(p.description ? { summary: p.description } : {}),
    ...(p.session ? { sessionId: p.session } : {}),
    at: Math.floor(p.at / 1000),
    proposal: p.id
  }
}

/** The proposal whose item `key` is; null for any other item. */
export const proposalOfKey = (key: string): string | null => (key.startsWith(PROPOSAL_KEY) && key.length > PROPOSAL_KEY.length ? key.slice(PROPOSAL_KEY.length) : null)

export type InboxAction = 'approve' | 'changes' | 'reject' | 'read' | 'snooze' | 'close' | 'restart' | 'release' | 'answer' | 'runHere' | 'moveHere'
export type InboxFilter = 'all' | 'question' | 'approval' | 'stuck' | 'failed' | 'snoozed'
export type Priority = 1 | 2 | 3 | 4 | 5 | 6

/**
 * Kanban block kinds that wait for a human (the engine `VALID_BLOCK_KINDS`): `needs_input` (a question or an OK)
 * and `capability` (missing access/tool). `dependency`/`transient` and legacy gates resolve on their own.
 */
export const HUMAN_BLOCK_KINDS: ReadonlySet<string> = new Set(['needs_input', 'capability'])

/** Translation key of each kanban diagnostic kind (literal keys, so the key guard sees them). */
export const STUCK_KIND_KEY: Record<string, string> = {
  stale_running: 'inbox.stuck.kind.staleRunning',
  repeated_failures: 'inbox.stuck.kind.repeatedFailures',
  repeated_crashes: 'inbox.stuck.kind.repeatedCrashes',
  stuck_in_blocked: 'inbox.stuck.kind.stuckInBlocked',
  block_unblock_cycling: 'inbox.stuck.kind.blockUnblockCycling',
  stranded_in_ready: 'inbox.stuck.kind.strandedInReady',
  review_dependency_deadlock: 'inbox.stuck.kind.reviewDependencyDeadlock',
  running_with_open_parents: 'inbox.stuck.kind.runningWithOpenParents',
  hallucinated_cards: 'inbox.stuck.kind.hallucinatedCards',
  prose_phantom_refs: 'inbox.stuck.kind.prosePhantomRefs',
  triage_aux_unavailable: 'inbox.stuck.kind.triageAuxUnavailable'
}

export const SEVERITY_KEY: Record<'warning' | 'error' | 'critical', string> = {
  warning: 'inbox.severity.warning',
  error: 'inbox.severity.error',
  critical: 'inbox.severity.critical'
}

/** Label of a kanban diagnostic kind in the live UI language; an unknown kind never shows its raw English id. */
export function stuckKindLabel(kind: string): string {
  return translateLive(STUCK_KIND_KEY[kind] ?? 'inbox.stuck.fallback')
}

/** The title to show: the translated `titleKey` of an app-made item, else its stored title (old items). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function itemTitle(item: Pick<InboxItem, 'title' | 'titleKey' | 'titleParams'>, t: (...args: any[]) => any = translateLive): string {
  return item.titleKey ? t(item.titleKey, item.titleParams) : item.title
}

/** The summary to show: the translated `summaryKey` of an app-made item, else its stored summary. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function itemSummary(item: Pick<InboxItem, 'summary' | 'summaryKey' | 'summaryParams'>, t: (...args: any[]) => any = translateLive): string | undefined {
  return item.summaryKey ? t(item.summaryKey, item.summaryParams) : item.summary
}

export const FILTER_LABEL_KEY: Record<InboxFilter, string> = {
  all: 'inbox.filter.all',
  question: 'inbox.filter.question',
  approval: 'inbox.filter.approval',
  stuck: 'inbox.filter.stuck',
  failed: 'inbox.filter.failed',
  snoozed: 'inbox.filter.snoozed'
}

/**
 * Kanban `created_by` values that mean a person made the task: the dashboard/app (`dashboard`), the CLI default
 * (`user`) and legacy rows without one. Any other value is a bot profile (the orchestrator `default`, a sub-agent,
 * `auto-decomposer`…): that task's result goes back to the bot that asked, not to the user's inbox.
 */
export function isHumanCreator(createdBy: string | null | undefined): boolean {
  return !createdBy || createdBy === 'user' || createdBy === 'dashboard'
}

const isAskQuestion = (item: InboxItem): boolean => item.kind === 'ask' && !!item.ask?.expectsAnswer

/** Which question it is: a later one may take the key of an item. A blocked task's question is told by its time. */
export const questionId = (item: InboxItem): string => item.ask?.askId ?? `at:${item.at}`

/** An open question of a bot, which the owner can talk over before deciding: not a key, an access or a code. */
export const isQuestion = (item: InboxItem): boolean =>
  !item.closed && (isAskQuestion(item) || (item.kind === 'blocked' && !item.signal && item.blockKind !== 'capability'))

/** The task that an open question to the owner is about, asked by its own block or by a bot's question; null for any other item. */
export function taskOfQuestion(item: InboxItem): { board: string; taskId: string } | null {
  const { board, taskId } = item.ask ?? item
  return isQuestion(item) && board && taskId ? { board, taskId } : null
}

/** The question that the owner sees in this item, to be named when they close it. None: it is no question. */
export const seenQuestion = (item: InboxItem): string | undefined => (isQuestion(item) ? questionId(item) : undefined)

/** Items that need the user (approve, answer, fix, unstick); done/cron/info items are only informational. */
export function isTodo(item: InboxItem): boolean {
  if (item.closed) return false
  switch (item.kind) {
    case 'approval':
    case 'blocked':
    case 'chat-approval':
    case 'stuck':
    case 'failed':
    case 'takeover':
    case 'engine':
    case 'homebase':
    case 'guest-join':
    case 'project':
    case 'cronMissed':
      return true
    case 'ask':
      return isAskQuestion(item)
    default:
      return false
  }
}

/**
 * What a "Discuss" conversation is about, one chat session per subject: `task:<board>:<taskId>` (kanban and
 * stuck items), `ask:<askId>`, `stranded:<since>` (the folded dispatcher item, talked over with
 * the engine) or `cron:<jobId>:<runId>` (a failed cron run, with the job's bot). Null: nothing to talk about.
 */
export function discussionSubject(item: InboxItem): string | null {
  if (item.kind === 'ask') {
    if (!item.ask) return null
    return item.ask.taskId && item.ask.board ? `task:${item.ask.board}:${item.ask.taskId}` : `ask:${item.ask.askId}`
  }
  if (item.key === STRANDED_KEY) return `stranded:${item.firstAt ?? item.at}`
  if ((item.key.startsWith('kanban:') || item.key.startsWith('stuck:')) && item.board && item.taskId) return `task:${item.board}:${item.taskId}`
  if (item.kind === 'failed' && item.jobId && item.runId) return `cron:${item.jobId}:${item.runId}`
  return null
}

/**
 * Every to-do can be talked over with someone (inbox never shows a dead end): its own chat session
 * (chat approval, takeover) or a seeded discussion about its subject.
 */
export function canDiscuss(item: InboxItem): boolean {
  if (!isTodo(item)) return false
  if (item.kind === 'chat-approval' || item.kind === 'takeover') return true
  return discussionSubject(item) !== null
}

export function isSnoozed(item: InboxItem, nowS: number): boolean {
  const s = item.snoozedUntil
  if (s === undefined) return false
  return s === 'activity' || s > nowS
}

/** 1 = most urgent, null = not a to-do. */
export function priorityOf(item: InboxItem): Priority | null {
  if (!isTodo(item)) return null
  switch (item.kind) {
    case 'blocked':
      return item.signal || item.blockKind === 'capability' ? 1 : 3
    // The engine is down (or two homes conflict): nothing else works until it is fixed.
    case 'engine':
    case 'homebase':
      return 1
    case 'takeover':
    case 'chat-approval':
    case 'guest-join':
    // A run that did not happen: its time is gone already.
    case 'cronMissed':
      return 2
    case 'ask':
      return 3
    case 'approval':
    case 'project':
      return 4
    case 'stuck':
      return item.stuck?.severity === 'warning' ? 6 : 5
    default:
      return 5
  }
}

export function canCloseWithoutAnswer(item: InboxItem): boolean {
  return item.kind === 'blocked' || item.kind === 'chat-approval' || isAskQuestion(item)
}

/** Buttons for a concrete item. `read` is labelled "Done" in the UI. */
export function actionsForItem(item: InboxItem): InboxAction[] {
  if (item.closed) return []
  switch (item.kind) {
    case 'approval':
      return ['approve', 'changes', 'reject', 'snooze']
    case 'blocked':
      return ['answer', 'reject', 'snooze', 'close']
    case 'chat-approval':
      return ['answer', 'snooze', 'close']
    case 'ask':
      return isAskQuestion(item) ? ['answer', 'snooze', 'close'] : ['read']
    case 'stuck':
      // The folded dispatcher item (no task of its own) can only wait.
      return item.taskId ? ['restart', 'changes', 'release', 'snooze'] : ['snooze']
    case 'failed':
      return item.taskId ? ['changes', 'snooze'] : ['read', 'snooze']
    // Answered where the number is shown.
    case 'guest-join':
    case 'takeover':
      return ['snooze']
    // Created only where it is shown whole (its card); no other action may stand for that.
    case 'project':
      return ['reject', 'snooze']
    // Its own buttons (Open log, Restart engine); it leaves when the engine runs again.
    case 'engine':
      return []
    // Resolved in Settings › Home (choose the real home); it leaves when the conflict is gone.
    case 'homebase':
      return []
    // Nothing runs without the owner's tap; it leaves by itself once the home runs the job again.
    case 'cronMissed':
      return ['runHere', 'moveHere', 'snooze']
    default:
      return ['read']
  }
}

export interface InboxGroups {
  todo: InboxItem[]
  info: InboxItem[]
  doneToday: InboxItem[]
  snoozed: InboxItem[]
}

const waitingSince = (i: InboxItem): number => i.firstAt ?? i.at

function byPriority(a: InboxItem, b: InboxItem): number {
  return (priorityOf(a) ?? 99) - (priorityOf(b) ?? 99) || waitingSince(a) - waitingSince(b)
}

/** inbox groups: to-dos by priority then waiting time, snoozed to-dos, informational items and closed-today items. */
export function groupInbox(items: InboxItem[], nowS: number): InboxGroups {
  const midnight = new Date(nowS * 1000)
  midnight.setHours(0, 0, 0, 0)
  const startS = midnight.getTime() / 1000
  const todos = items.filter(isTodo)
  return {
    todo: todos.filter((i) => !isSnoozed(i, nowS)).sort(byPriority),
    snoozed: todos.filter((i) => isSnoozed(i, nowS)).sort(byPriority),
    // A notice is said once: it stays until it is read, also after the day it came.
    info: items.filter((i) => !i.closed && !isTodo(i) && (i.at >= startS || i.kind === 'notice')).sort((a, b) => b.at - a.at),
    doneToday: items.filter((i) => !!i.closed && i.closed.at >= startS).sort((a, b) => (b.closed?.at ?? 0) - (a.closed?.at ?? 0))
  }
}

/** "Needs you" badge: to-dos that are not snoozed. */
export function badgeCount(items: InboxItem[], nowS: number = Math.floor(Date.now() / 1000)): number {
  return groupInbox(items, nowS).todo.length
}

/** Counts toward the badge / tray: a to-do that is not snoozed. */
export function countsTowardBadge(item: InboxItem, nowS: number = Math.floor(Date.now() / 1000)): boolean {
  return isTodo(item) && !isSnoozed(item, nowS)
}

export function filterInbox(items: InboxItem[], filter: InboxFilter, nowS: number): InboxItem[] {
  const g = groupInbox(items, nowS)
  const isClarify = (i: InboxItem) => i.kind === 'chat-approval' && i.request?.method === 'clarify'
  switch (filter) {
    case 'snoozed':
      return g.snoozed
    case 'question':
      return g.todo.filter((i) => i.kind === 'blocked' || i.kind === 'ask' || isClarify(i))
    case 'approval':
      return g.todo.filter((i) => i.kind === 'approval' || i.kind === 'guest-join' || i.kind === 'project' || (i.kind === 'chat-approval' && !isClarify(i)))
    case 'stuck':
      return g.todo.filter((i) => i.kind === 'stuck')
    case 'failed':
      return g.todo.filter((i) => i.kind === 'failed')
    default:
      return g.todo
  }
}

/** Snooze choices at `nowMs` (local wall clock): tomorrow 09:00, today 18:00 (only before 18:00), until new activity. */
export function snoozeOptions(nowMs: number): { label: string; labelKey: string; until: number | 'activity' }[] {
  const now = new Date(nowMs)
  const out: { label: string; labelKey: string; until: number | 'activity' }[] = [
    { label: translateLive('inbox.snooze.tomorrow'), labelKey: 'inbox.snooze.tomorrow', until: new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 9, 0).getTime() / 1000 }
  ]
  if (now.getHours() < 18) out.push({ label: translateLive('inbox.snooze.today'), labelKey: 'inbox.snooze.today', until: new Date(now.getFullYear(), now.getMonth(), now.getDate(), 18, 0).getTime() / 1000 })
  out.push({ label: translateLive('inbox.snooze.activity'), labelKey: 'inbox.snooze.activity', until: 'activity' })
  return out
}

/** `reply.previous` of an answer given with a button (no typed text); the UI shows `home.detail.previousReplyButton`. */
export const BUTTON_REPLY = ''
/** What older versions stored instead of BUTTON_REPLY. */
export const LEGACY_BUTTON_REPLY = '(gombbal válaszoltál)' // i18n-ignore: legacy stored marker, read only to map it to BUTTON_REPLY

/** Whether a stored previous answer was a button (the marker, or the Hungarian placeholder stored before it). */
export const isButtonReply = (previous: string): boolean => previous === BUTTON_REPLY || previous === LEGACY_BUTTON_REPLY
