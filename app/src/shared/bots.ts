// Round 24 shared contracts for the Bots redesign: sections, groups, lifecycle, create/delete/pause and the overview.
// Imported by main and renderer: no Node imports.
import type { BotStatus } from './home'

// ---- bot page sections ----

export type BotSection =
  | 'overview'
  | 'conversations'
  | 'runs'
  | 'usage'
  | 'personality'
  | 'model'
  | 'tools'
  | 'skills'
  | 'mcp'
  | 'messaging'
  | 'cron'
  | 'keys'
  | 'memory'

/** In this order in the section nav. */
export const BOT_SECTIONS: readonly BotSection[] = [
  'overview',
  'conversations',
  'runs',
  'usage',
  'personality',
  'model',
  'tools',
  'skills',
  'mcp',
  'messaging',
  'cron',
  'keys',
  'memory'
]

export const BOT_SECTION_LABEL_KEYS: Record<BotSection, string> = {
  overview: 'bots.section.overview',
  conversations: 'bots.section.conversations',
  runs: 'bots.section.runs',
  usage: 'bots.section.usage',
  personality: 'bots.section.personality',
  model: 'bots.section.model',
  tools: 'bots.section.tools',
  skills: 'bots.section.skills',
  mcp: 'bots.section.mcp',
  messaging: 'bots.section.messaging',
  cron: 'bots.section.cron',
  keys: 'bots.section.keys',
  memory: 'bots.section.memory'
}

/** Under the "Settings" label in the nav. */
export const SETTINGS_SECTIONS: readonly BotSection[] = BOT_SECTIONS.slice(BOT_SECTIONS.indexOf('personality'))

// ---- list groups ----

export type BotGroup = 'stuck' | 'working' | 'idle' | 'asleep' | 'paused'

export const BOT_GROUP_LABEL_KEYS: Record<BotGroup, string> = {
  stuck: 'bots.group.stuck',
  working: 'bots.group.working',
  idle: 'bots.group.idle',
  asleep: 'bots.group.asleep',
  paused: 'bots.group.paused'
}

export const BOT_GROUP_ORDER: readonly BotGroup[] = ['stuck', 'working', 'idle', 'asleep', 'paused']

/** App-side lifecycle of a bot: the pause is stored by the app (prefs), the gateway state comes from `/api/profiles`. */
export interface BotLifecycle {
  name: string
  paused: boolean
  /** ms epoch */
  pausedAt: number | null
  /** Cron job ids the pause switched off (and the resume switches back on). */
  pausedJobs: string[]
  gatewayRunning: boolean
}

/** paused > stuck > working > (gateway not running → asleep) > idle */
export function botGroup(state: BotStatus['state'], life: BotLifecycle | undefined): BotGroup {
  if (life?.paused) return 'paused'
  if (state === 'stuck' || state === 'working') return state
  if (life && !life.gatewayRunning) return 'asleep'
  return 'idle'
}

// ---- profile names (hermes_cli/profiles.py) ----

export const PROFILE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/

/** A bot's name as the sync and the projects take it: one rule, so that nothing one of them keeps is dropped by the other. */
export const BOT_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/

/** hermes_cli/profiles.py `_RESERVED_NAMES`. */
export const RESERVED_PROFILE_NAMES: readonly string[] = ['hermes', 'default', 'test', 'tmp', 'root', 'sudo']

/** hermes_cli/profiles.py `_HERMES_SUBCOMMANDS`: a valid profile name, but no command (alias) is made → the wizard says "command: not made". */
export const NO_ALIAS_NAMES: readonly string[] = [
  'chat', 'model', 'gateway', 'setup', 'whatsapp', 'login', 'logout', 'status', 'cron', 'doctor', 'dump', 'config', 'pairing',
  'skills', 'tools', 'mcp', 'connectors', 'sessions', 'insights', 'version', 'update', 'uninstall', 'profile', 'plugins', 'acp'
]

/** Letters NFD does not split into base + accent: "Łukasz" → "Lukasz", "Ørsted" → "Orsted", "Straße" → "Strasse". */
const TRANSLIT: Record<string, string> = { ł: 'l', Ł: 'L', ø: 'o', Ø: 'O', đ: 'd', Đ: 'D', ß: 'ss', æ: 'ae', Æ: 'AE', œ: 'oe', Œ: 'OE', þ: 'th', Þ: 'Th', ð: 'd', Ð: 'D', ı: 'i' }

const stripAccents = (s: string): string =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[łŁøØđĐßæÆœŒþÞðÐı]/g, (c) => TRANSLIT[c] ?? c)

/** "Café Bot" → "cafe-bot": accents off, lowercase, [^a-z0-9_-] → '-', repeated '-' merged, edge '-' trimmed, max 64. */
export function profileIdFor(displayName: string): string {
  const id = stripAccents(displayName)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
  return id.slice(0, 64).replace(/-+$/, '')
}

export type NameCheck = { ok: true; id: string } | { ok: false; id: string; reason: 'empty' | 'invalid' | 'reserved' | 'share' | 'taken' }

/** `invalid` also when the typed name itself does not start with a letter or digit ("-abc"), so the id is never a silent rewrite of it. */
export function checkProfileName(displayName: string, existing: readonly string[]): NameCheck {
  const trimmed = displayName.trim()
  const id = profileIdFor(trimmed)
  if (!trimmed) return { ok: false, id, reason: 'empty' }
  if (!/^[a-z0-9]/i.test(stripAccents(trimmed)) || !PROFILE_ID.test(id)) return { ok: false, id, reason: 'invalid' }
  if (RESERVED_PROFILE_NAMES.includes(id)) return { ok: false, id, reason: 'reserved' }
  if (id.startsWith('share-')) return { ok: false, id, reason: 'share' }
  if (existing.includes(id)) return { ok: false, id, reason: 'taken' }
  return { ok: true, id }
}

/** BotCreate-03 texts (translation keys; `{{name}}` is the typed name). */
export const NAME_ERROR_KEYS: Record<Exclude<NameCheck, { ok: true }>['reason'], string> = {
  empty: 'bots.nameError.empty',
  invalid: 'bots.nameError.invalid',
  reserved: 'bots.nameError.reserved',
  share: 'bots.nameError.share',
  taken: 'bots.nameError.taken'
}

// ---- templates & create ----

export interface BotTemplate {
  id: 'ppc' | 'writer' | 'research' | 'fin' | 'empty'
  /** Translation keys (the wizard's tile). */
  titleKey: string
  icon: string
  descriptionKey: string
  /** UI copy (translation keys); null = none (the empty template). */
  roleKey: string | null
  blurbKey: string | null
  /** The blurb before the owner's name is known, when `blurbKey` names the owner. */
  blurbNoOwnerKey?: string
  /** Bot-facing (English); null = engine default personality */
  soul: string | null
  /** Only a suggestion; null = like the main bot. */
  model: { provider: string; model: string } | null
  toolsets: string[]
  keepSkills: string[]
  mcpServers: string[]
  /** UI copy (translation keys): the owner edits the prompt, and it is relayed as written. */
  routine: { nameKey: string; schedule: string; promptKey: string } | null
  /** "Try it" questions on the done page (translation keys). */
  tryAskingKeys: string[]
}

export interface CreateBotInput {
  id: string
  /** The same as `id`, when that does not follow from the name: an imported bot keeps its name but needs an id of its own. */
  profileId?: string
  displayName: string
  role: string
  blurb: string
  source: { kind: 'template'; templateId: BotTemplate['id'] } | { kind: 'empty' } | { kind: 'clone'; from: string }
  /** data URL; null = default colour, nothing is written */
  avatar: string | null
  soul: string | null
  /** null = the default profile's model */
  model: { provider: string; model: string } | null
  reasoningEffort: string | null
  toolsets: Record<string, boolean>
  keepSkills: string[] | null
  mcpEnabled: Record<string, boolean>
  /** "Writing Documents" (the app's MCP server) */
  appMcp: boolean
  telegram: { token: string; allowedUsers: string } | null
  /** `label`: the schedule in words as the wizard shows it ("Monday · 8:00"), for the progress line. */
  routine: { name: string; schedule: string; prompt: string; label?: string } | null
  /** "Keys and accounts · Shared with the main bot" (mirror_credentials + share_auth); unset = true. */
  shareKeys?: boolean
  /** The first routine's `deliver` target; unset = 'local'. */
  routineDeliver?: string
  /** Telegram "Home channel" (TELEGRAM_HOME_CHANNEL); unset = none. */
  telegramHomeChannel?: string
}

export type CreateStep = 'profile' | 'soul' | 'model' | 'access' | 'channel' | 'gateway' | 'routine' | 'appMcp'

export const CREATE_STEP_LABEL_KEYS: Record<CreateStep, string> = {
  profile: 'bots.createStep.profile',
  soul: 'bots.createStep.soul',
  model: 'bots.createStep.model',
  access: 'bots.createStep.access',
  channel: 'bots.createStep.channel',
  gateway: 'bots.createStep.gateway',
  routine: 'bots.createStep.routine',
  appMcp: 'bots.createStep.appMcp'
}

export type StepStatus = 'pending' | 'running' | 'done' | 'skipped' | 'failed'

/** Pushed on `botCreateProgress` while `botCreate` runs. */
export interface CreateProgress {
  id: string
  step: CreateStep
  status: StepStatus
  detail?: string
  ms?: number
}

export interface CreateBotResult {
  id: string
  created: boolean
  steps: CreateProgress[]
  warnings: string[]
}

// ---- delete & pause ----

export interface DeleteBotPreview {
  id: string
  displayName: string
  sessions: number | null
  cronJobs: { id: string; name: string }[]
  skills: number | null
  channels: { platform: string; label: string }[]
  alias: boolean
  kanbanTasks: number | null
}

export interface DeleteBotResult {
  settlementPending: boolean
  retryCommand: string | null
}

/** `message` is Hungarian; `detail` = the server's own words (hover only). `warn`: it went through, but not all
 * of it could be confirmed (the gateway did not report the new state in time). */
export type PauseOutcome =
  | { ok: true; life: BotLifecycle; warn?: string }
  | { ok: false; reason: 'live-session' | 'refused' | 'http'; message: string; detail?: string }

// ---- overview ----

export interface OverviewRow {
  kind: 'task' | 'waiting' | 'routine' | 'skills' | 'channel' | 'mcp' | 'toolsets' | 'keys' | 'approval' | 'paused'
  title: string
  sub?: string
  /** A "nothing here yet" placeholder row (drawn dimmed). */
  empty?: boolean
  /** `paused`: the bot's pause badge (told by this flag, never by its translated text). */
  badge?: { text: string; tone: 'ok' | 'warn' | 'danger' | 'muted'; paused?: true }
  action?: { label: string; target: { section: BotSection } | { session: string; profile: string } | { inbox: string } }
}

/** One row of the new-bot checklist. `sub` = what is there when done; `job` = the routine "Run now" runs. */
export interface SetupStep {
  key: 'role' | 'soul' | 'model' | 'tools' | 'channel' | 'routine' | 'chat'
  label: string
  done: boolean
  section: BotSection
  sub?: string
  job?: { id: string; profile: string }
}

export interface BotOverview {
  now: OverviewRow[]
  does: OverviewRow[]
  reaches: OverviewRow[]
  asksBefore: OverviewRow[]
  week: { turns: number; tokens: number; toolCalls: number; cost: number | null } | null
  /** A just-created or half-set-up bot only, else null (BotCreate-12/13, BotDetail "Set up"). */
  setup: SetupStep[] | null
  recent: { id: string; title: string; lastActive: number }[]
  /** Some source did not arrive. */
  partial: boolean
}
