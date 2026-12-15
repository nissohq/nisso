import { toolsetLabel } from '../../shared/bot-templates'
import { decodeError } from '../../shared/i18n/errors'
import type { AgentWarningCode, ImportKind, ImportPhase, ImportResult, ImportWarning, ItemWarningCode, SkipReason } from '../../shared/importer'

export type T = (key: string, options?: Record<string, unknown>) => string
export type SkippedRow = ImportResult['agents'][number]['skipped'][number]

// Every code that the main process can send has its words here. One that this version does not know gets a general text,
// so that no code reaches the screen.

const own = <V>(o: Record<string, V>, k: string): V | undefined => (Object.hasOwn(o, k) ? o[k] : undefined)

export const SOURCE_KEYS: Record<ImportKind, string> = { hermes: 'importer.source.hermes', openclaw: 'importer.source.openclaw' }

export const PHASE_KEYS: Record<ImportPhase, string> = {
  agents: 'importer.phase.agents',
  skills: 'importer.phase.skills',
  mcp: 'importer.phase.mcp',
  schedules: 'importer.phase.schedules',
  tasks: 'importer.phase.tasks',
  telegram: 'importer.phase.telegram',
  memories: 'importer.phase.memories',
  conversations: 'importer.phase.conversations'
}

export const DOING_KEYS: Record<ImportPhase, string> = {
  agents: 'importer.progress.agents',
  skills: 'importer.progress.skills',
  mcp: 'importer.progress.mcp',
  schedules: 'importer.progress.schedules',
  tasks: 'importer.progress.tasks',
  telegram: 'importer.progress.telegram',
  memories: 'importer.progress.memories',
  conversations: 'importer.progress.conversations'
}

/** With `n`: how many came. */
export const CAME_KEYS: Record<ImportPhase, string> = {
  agents: 'importer.came.agents',
  skills: 'importer.came.skills',
  mcp: 'importer.came.mcp',
  schedules: 'importer.came.schedules',
  tasks: 'importer.came.tasks',
  telegram: 'importer.came.telegram',
  memories: 'importer.came.memories',
  conversations: 'importer.came.conversations'
}

// Not the error texts of the same codes: those ask the user to try again, and a waiting run goes on by itself.
const WAITING_KEYS: Record<string, string> = {
  'importer.engineAway': 'importer.waiting.engineAway',
  'importer.moving': 'importer.waiting.moving',
  'importer.memoryNotReady': 'importer.waiting.memoryNotReady',
  'importer.diskFull': 'importer.waiting.diskFull',
  'importer.engineMissing': 'importer.waiting.engineMissing',
  'importer.memoriesFailed': 'importer.waiting.memoriesFailed',
  'importer.conversationsFailed': 'importer.waiting.conversationsFailed'
}
export const waitingText = (code: string | null, t: T): string => t(own(WAITING_KEYS, code ?? '') ?? 'importer.waiting.other')

const REASON_KEYS: Record<SkipReason, string> = {
  exists: 'importer.reason.exists',
  ownKept: 'importer.reason.ownKept',
  duplicate: 'importer.reason.duplicate',
  filtered: 'importer.reason.filtered',
  tooBig: 'importer.reason.tooBig',
  deletedHere: 'importer.reason.deletedHere',
  needsKeys: 'importer.reason.needsKeys',
  newerVersion: 'importer.reason.newerVersion',
  unreadable: 'importer.reason.unreadable',
  offline: 'importer.reason.offline',
  elsewhere: 'importer.reason.elsewhere',
  noCounterpart: 'importer.reason.noCounterpart',
  setUpAgain: 'importer.reason.setUpAgain',
  engineTooOld: 'importer.reason.engineTooOld',
  failed: 'importer.reason.failed'
}

/** Where the same code means something else, by `phase.reason`. */
const PHASE_REASON_KEYS: Record<string, string> = {
  'agents.exists': 'importer.reason.agentExists',
  'schedules.filtered': 'importer.reason.jobFinished',
  'memories.filtered': 'importer.reason.memoryRefused',
  'memories.tooBig': 'importer.reason.memoryTooBig',
  'skills.needsKeys': 'importer.reason.skillNoKeys',
  'tasks.deletedHere': 'importer.reason.boardArchived',
  'mcp.needsKeys': 'importer.reason.mcpNoKeys',
  'schedules.needsKeys': 'importer.reason.jobNoKeys',
  'telegram.needsKeys': 'importer.reason.telegramNoKeys'
}

/** The row stands for its whole phase: "conversations", or the agent's name in phase `agents`. */
export const isWholePhase = (s: SkippedRow, agentName: string): boolean => s.name === s.phase || (s.phase === 'agents' && s.name === agentName)

export function reasonKey(s: SkippedRow, agentName: string): string {
  if (s.reason === 'failed' && isWholePhase(s, agentName)) return s.phase === 'agents' ? 'importer.reason.agentFailed' : 'importer.reason.broke'
  // With a count, only that many messages of the conversation stayed behind.
  if (s.phase === 'conversations' && s.reason === 'tooBig') return s.count ? 'importer.reason.messagesTooBig' : 'importer.reason.conversationTooBig'
  return own(PHASE_REASON_KEYS, `${s.phase}.${s.reason}`) ?? own(REASON_KEYS, s.reason) ?? 'importer.reason.other'
}
export const reasonText = (s: SkippedRow, agentName: string, t: T): string => t(reasonKey(s, agentName))

const WARNING_KEYS: Record<ItemWarningCode | AgentWarningCode, string> = {
  usesSourcePath: 'importer.warning.usesSourcePath',
  modelCleared: 'importer.warning.modelCleared',
  fieldsDropped: 'importer.warning.fieldsDropped',
  notPaused: 'importer.warning.notPaused',
  replacedStock: 'importer.warning.replacedStock',
  renamed: 'importer.warning.renamed',
  nameClash: 'importer.warning.nameClash',
  allowedUsersKept: 'importer.warning.allowedUsersKept',
  dateDropped: 'importer.warning.dateDropped',
  labelsDropped: 'importer.warning.labelsDropped',
  noCounterpart: 'importer.warning.noCounterpart',
  detached: 'importer.warning.detached',
  partial: 'importer.warning.partial',
  tasksPaused: 'importer.warning.tasksPaused',
  unassigned: 'importer.warning.unassigned',
  profile: 'importer.warning.profile',
  soul: 'importer.warning.soul',
  model: 'importer.warning.model',
  access: 'importer.warning.access',
  channel: 'importer.warning.channel',
  gateway: 'importer.warning.gateway',
  routine: 'importer.warning.routine',
  appMcp: 'importer.warning.appMcp',
  description: 'importer.warning.description',
  name: 'importer.warning.name',
  toolset: 'importer.warning.toolset',
  mcpLimit: 'importer.warning.mcpLimit',
  mainToolsKept: 'importer.warning.mainToolsKept'
}
export const warningText = (code: string, t: T): string => t(own(WARNING_KEYS as Record<string, string>, code) ?? 'importer.warning.other')

/** The settings of a schedule that can get lost. */
const FIELD_KEYS: Record<string, string> = {
  workdir: 'importer.field.workdir',
  deliver: 'importer.field.deliver',
  origin: 'importer.field.origin',
  context_from: 'importer.field.contextFrom',
  failure_deliver: 'importer.field.failureDeliver',
  reasoning_effort: 'importer.field.effort',
  monitor_script: 'importer.field.monitorScript',
  monitor_url: 'importer.field.monitorUrl',
  interpreter: 'importer.field.interpreter',
  attach_to_session: 'importer.field.session'
}

/** Empty for one that has no words here: its raw name says nothing to the user. */
function toolText(name: string, t: T): string {
  const label = toolsetLabel(name, t)
  return label === name ? '' : label
}

/** What a warning is about: the thing by its name, with the detail where that says more. Empty when its text says it all. */
export function warningItem(w: ImportWarning, agentName: string, t: T): string {
  const name = nameText(w, agentName, t)
  if (w.phase === 'agents') return !w.detail ? '' : w.code === 'toolset' ? toolText(w.detail, t) : w.code === 'mcpLimit' ? w.detail : ''
  if (w.name === w.phase) return ''
  if (!w.detail) return name
  if (w.code === 'renamed') return t('importer.result.renamed', { name, detail: w.detail })
  if (w.code !== 'fieldsDropped') return name
  const fields = w.detail.split(',').map((f) => t(own(FIELD_KEYS, f.trim()) ?? 'importer.field.other'))
  return t('importer.result.withDetail', { name, detail: [...new Set(fields)].join(', ') })
}

/** Parts of a source that could not be read. */
const PROBLEM_KEYS: Record<string, string> = {
  config: 'importer.name.settings',
  env: 'importer.name.env',
  profile: 'importer.name.profile',
  soul: 'importer.name.persona',
  persona: 'importer.name.persona',
  memories: 'importer.name.memoryFiles',
  nisso_memory: 'importer.name.oldMemory',
  skills: 'importer.name.skills',
  mcp: 'importer.name.mcp',
  cron: 'importer.name.schedules',
  schedules: 'importer.name.schedules',
  'cron.json': 'importer.name.schedules',
  tasks: 'importer.name.tasks',
  hindsight: 'importer.name.hindsight',
  workspace: 'importer.name.workspace',
  sessions: 'importer.name.conversations',
  conversations: 'importer.name.conversations',
  telegram: 'importer.name.telegram'
}
export const problemText = (code: string, t: T): string => t(own(PROBLEM_KEYS, code) ?? 'importer.name.otherPart')

const MEMORY_KEYS: Record<string, string> = {
  'memory/': 'importer.name.notes',
  'entries.jsonl': 'importer.name.oldMemory',
  'nisso_memory.db': 'importer.name.oldMemory',
  'nisso_memory.db/retracted': 'importer.name.retracted',
  'nisso_memory.db/guests': 'importer.name.guests',
  'nisso_memory.db/daily_logs': 'importer.name.dailyLogs'
}

const NOT_BROUGHT_KEYS: Record<string, string> = {
  extra_skills: 'importer.name.extraSkills',
  personal_skills: 'importer.name.personalSkills',
  telegram_second_bot: 'importer.name.secondBot',
  telegram_allowed_by_name: 'importer.name.allowedByName',
  telegram_groups: 'importer.name.groups',
  session_store: 'importer.name.sessionStore'
}

const CHANNELS: Record<string, string> = { whatsapp: 'WhatsApp', imessage: 'iMessage', irc: 'IRC', sms: 'SMS', line: 'LINE', qqbot: 'QQ', dingtalk: 'DingTalk', wecom: 'WeCom', google_chat: 'Google Chat', googlechat: 'Google Chat', teams: 'Microsoft Teams', msteams: 'Microsoft Teams' }
/** Names of products: the same in every language. */
export const channelText = (id: string): string => own(CHANNELS, id) ?? id.replace(/[_-]+/g, ' ').replace(/(^| )\p{L}/gu, (c) => c.toUpperCase())

/** The name of a thing: its own, as the user knows it, or words for a code of ours. A skill, a server, a schedule and a
 * conversation can have any name, also one that is a code elsewhere. */
export function nameText(row: Pick<SkippedRow, 'phase' | 'name'> & { reason?: SkipReason }, agentName: string, t: T): string {
  const { phase, name, reason } = row
  if (phase === 'agents' && name === agentName) return name
  if (name === phase) return problemText(name, t)
  if (reason === 'noCounterpart') {
    const [, kind, server] = /^(mcp_oauth|mcp_fields):(.*)$/s.exec(name) ?? []
    if (kind) return t(kind === 'mcp_oauth' ? 'importer.name.oauth' : 'importer.name.mcpFields', { name: server })
    const key = own(NOT_BROUGHT_KEYS, name)
    if (key) return t(key)
  }
  if (phase === 'memories') {
    const key = own(MEMORY_KEYS, name) ?? own(PROBLEM_KEYS, name)
    if (key) return t(key)
    return name.startsWith('memory/') || /\.\w+$/.test(name) ? name : t('importer.name.bank', { name })
  }
  if (phase === 'tasks') return name === 'tasks/files' ? t('importer.name.taskFiles') : t('importer.name.board', { name })
  if (phase === 'telegram') return /^TELEGRAM_/.test(name) ? t('importer.name.telegramSetting', { name: name.slice(9).replaceAll('_', ' ').toLowerCase() }) : channelText(name)
  if (phase === 'schedules' && reason === 'unreadable' && (name === 'cron' || name === 'cron.json')) return problemText(name, t)
  // Files of the workspace have their own names; anything else here is a code.
  if (phase === 'agents' && /^[a-z_]+$/.test(name)) return problemText(name, t)
  return name
}

/** The name of a value or a file that did not come, as the user would look for it. */
export function missingText(place: string, t: T): string {
  const arg = /^args\.(\d+)$/.exec(place)
  if (arg) return t('importer.name.secretAt', { n: Number(arg[1]) + 1 })
  const named = /^(?:env|headers)\.(.+)$/s.exec(place)
  if (named) return named[1]
  if (place === 'url') return t('importer.name.address')
  return place.includes('/') || /^[A-Z][A-Z0-9_]*$/.test(place) || /^\.?[\w-]+\.(json|env|txt|ya?ml|toml|pem|key|p12)$/i.test(place) || place === '.env' ? place : t('importer.name.secret')
}

/** The text of an error of ours; anything else could hold a path or a raw message. */
export function importErrorText(e: unknown, t: T): string {
  const d = decodeError(e)
  return (d && t(`errors.${d.code}`, d.params)) || t('errors.importer.failed')
}
