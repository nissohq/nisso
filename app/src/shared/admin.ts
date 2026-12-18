import type { LentBot } from './sharing-guest'
import type { SessionListItem, StoredRow } from './chat'
import { errorMessage, translateLive, type ErrorT } from './i18n/errors'
import { ENGINE_HTTP_ERROR } from './legacy-names'
import type { Lang, LanguageSetting } from './i18n/lang'
import type { EngineMode } from './engine'
import type { OnboardingStatus } from './onboarding'

/** One row of `GET /api/skills` (a bare array on the real server). */
export interface AdminSkill {
  name: string
  description: string
  category: string | null
  enabled: boolean
  locked: boolean
  usage: number
  /** 'hub' | 'bundled' | 'external' | 'agent' */
  provenance: string
}

export interface SkillContent {
  name: string
  content: string
  path: string
}

/** One row of `GET /api/mcp/servers` `.servers`. */
export interface McpServer {
  name: string
  transport: string
  url: string | null
  command: string | null
  enabled: boolean
  /** The server's tool filter. `include` (a whitelist, `[]` = none) wins over `exclude` (a blacklist).
   * Entries may be fnmatch globs. `null` = no filter: every tool. */
  tools: { include: string[] | null; exclude: string[] } | null
  /** 'plugin' servers cannot be toggled (409). */
  source: 'plugin' | 'config' | string
  plugin: string | null
}

/** A `kind:'memory'` node of `GET /api/learning/graph`. */
export interface MemoryEntry {
  /** `memory:<source>:<index>:<fingerprint>`. The server resolves it by the fingerprint (the entry's
   * text), so only the edited or deleted entry's own id goes stale: refresh the list after a write. */
  id: string
  label: string
  /** 'memory' (MEMORY.md) | 'profile' (USER.md) */
  source: string
  /** unix seconds */
  timestamp: number | null
  pinned: boolean
}

export interface MemoryDetail {
  id: string
  label: string
  content: string
}

export interface ModelInfo {
  model: string
  provider: string
  effectiveContextLength: number
  capabilities: Record<string, unknown>
  /** Main-slot reasoning effort ('low' | 'medium' | 'high'), '' when unknown. */
  effort: string
}

/** One subscription window of a provider (e.g. Claude's 5-hour session or weekly cap). */
export interface UsageWindow {
  /** The engine's English label: 'Current session', 'Current week', 'Opus week', 'Sonnet week', ... */
  label: string
  usedPercent: number
  /** ISO time the window rolls over; null when unknown. */
  resetsAt: string | null
  /** 'model': caps only one model family (Opus/Sonnet weekly). */
  scope: 'account' | 'model'
}

export interface ModelProviderOption {
  slug: string
  name: string
  isCurrent: boolean
  models: string[]
  /** Subscription usage from the engine's cache (signed-in plans only); empty when unknown. */
  usage: UsageWindow[]
}

/** The official engine plugin `claude-subscription-directsdk` (shipped by the app, provider-plugins.ts): turns run on
 * the Claude subscription through the `claude` CLI logged in under the engine's own CLAUDE_CONFIG_DIR. */
export const CLAUDE_SUBSCRIPTION_PROVIDER = 'claude-subscription-directsdk-experimental'

export interface ModelOptions {
  model: string
  provider: string
  providers: ModelProviderOption[]
}

export type SetModelResult = { ok: true } | { confirmRequired: true; message: string }

export interface AdminProfile {
  name: string
  displayName: string
  isDefault: boolean
  model: string | null
  provider: string | null
  skillCount: number
  description: string | null
  /** `gateway_running` (a multiplexed profile counts as running). Round 24. */
  gatewayRunning?: boolean
  /** `has_alias`: a `~/.local/bin/<name>` wrapper command exists. Round 24. */
  hasAlias?: boolean
}

export interface ProfileSoul {
  content: string
  exists: boolean
}

/** A configurable toolset (`GET /api/tools/toolsets`). */
export interface Toolset {
  name: string
  label: string
  description: string
  platformLabel: string
  enabled: boolean
  /** Its credentials are present (some toolsets need an API key). */
  configured: boolean
  tools: string[]
}

/** One credential field of a messaging platform. */
export interface PlatformEnvVar {
  key: string
  prompt: string
  description: string
  help: string
  url: string | null
  required: boolean
  isSet: boolean
  isPassword: boolean
  /** Allowlist-style value (comma separated): the plain value is returned so it can be edited. */
  isList: boolean
  value: string | null
  redacted: string
  advanced: boolean
}

/** A messaging channel of a bot (`GET /api/messaging/platforms`). */
export interface MessagingPlatform {
  id: string
  name: string
  description: string
  docsUrl: string | null
  enabled: boolean
  configured: boolean
  gatewayRunning: boolean
  state: string
  errorMessage: string | null
  envVars: PlatformEnvVar[]
}

export interface PlatformUpdate {
  enabled?: boolean
  env?: Record<string, string>
  clearEnv?: string[]
}

/** One .env key of a bot (`GET /api/env`). Values are never returned, only a redacted preview. */
export interface EnvKey {
  key: string
  isSet: boolean
  redacted: string
  description: string
  url: string | null
  category: string
  isPassword: boolean
  custom: boolean
  advanced: boolean
  provider: string
}

/** A recent interactive session's last transcript rows (chronological), for artifact extraction. */
export interface ArtifactSource {
  /** `origin` as at `SessionListItem`; missing: an older Nisso, which does not say it. */
  session: { id: string; title: string | null; profile: string; origin?: SessionListItem['origin'] }
  rows: StoredRow[]
}

export interface AppPrefs {
  launchAtLogin: boolean
  /** False when not packaged or not installed in /Applications: the toggle does nothing there. */
  launchAtLoginAvailable: boolean
  notificationsEnabled: boolean
  /** 'HH:MM' of the morning summary, '' = off. */
  briefTime: string
  /** Bot profile names hidden from the sidebar Team list (a view setting only). */
  hiddenBots: string[]
  /** The bot a new conversation starts with. */
  primaryBot: string
  /** A bot of somebody else's Nisso that the new-conversation button starts with instead; absent: the primary bot. */
  newChatBot?: LentBot
  /** Bots answer the questions that other bots ask; absent: never chosen, off. */
  botsAnswerQuestions?: boolean
  /** The kanban: its places in the app, and a card for what the bots work on. Absent (an older Mac): on. */
  kanban?: boolean
  /** The UI language setting; 'auto' follows the Mac's locale. */
  language: LanguageSetting
  /** The language actually in use (the setting resolved against the Mac's locale). */
  languageResolved: Lang
  /** How the app and the bots address the owner (Your name). */
  ownerName: string
  /** Folders the document views browse. */
  documentRoots: DocumentRoot[]
  /** Which engine the app runs on; null until chosen (fresh install). */
  engineMode: EngineMode | null
  /** The first-run wizard's status (28); the renderer shows the wizard until 'done'. */
  onboardingStatus: OnboardingStatus
  /** 29: taken over from the old app's userData (`from` tildified, `at` ms); null/absent when not migrated. */
  migratedFrom?: { from: string; at: number } | null
  /** Light, dark or the Mac's own setting. */
  theme: ThemeSetting
  /** The tab at the side of the screen, above other apps. */
  edgeTab: boolean
  /** How see-through that tab is: 0 (solid) to 100 (glass). */
  edgeGlass: number
}

/** The app's appearance; 'system' follows macOS. */
export type ThemeSetting = 'system' | 'light' | 'dark'
export const isThemeSetting = (v: unknown): v is ThemeSetting => v === 'system' || v === 'light' || v === 'dark'

/** A folder the document views browse, with its display label. */
export interface DocumentRoot {
  label: string
  path: string
}

export type AppPrefsPatch = Partial<Pick<AppPrefs, 'launchAtLogin' | 'notificationsEnabled' | 'briefTime' | 'hiddenBots' | 'primaryBot' | 'newChatBot' | 'botsAnswerQuestions' | 'kanban' | 'language' | 'ownerName' | 'documentRoots' | 'theme' | 'edgeTab' | 'edgeGlass'>>

export type AdminErrorCode = 'plugin' | 'confirm' | 'notfound' | 'conflict' | 'refused' | 'http'

/** Every AdminError message starts with `[code] ` so the renderer can branch after IPC drops `code`. */
const TAG = /\[(plugin|confirm|notfound|conflict|refused|http)\] /

/** Separates a Hungarian error text from the server's own (often English) words; the UI shows only the
 * first part and keeps the rest for a hover title. */
export const DETAIL_SEP = '\n⟨részletek⟩\n' // i18n-ignore: wire separator, never shown

/** `text` with the server's raw `detail` attached for hover (nothing attached when empty). */
export const withDetail = (text: string, detail: string | null | undefined): string => (detail && detail.trim() ? `${text}${DETAIL_SEP}${detail.trim()}` : text)

/** Splits a message made by `withDetail` (`detail` = '' when none). */
export function splitDetail(msg: string): { text: string; detail: string } {
  const i = msg.indexOf(DETAIL_SEP)
  return i < 0 ? { text: msg, detail: '' } : { text: msg.slice(0, i), detail: msg.slice(i + DETAIL_SEP.length) }
}

const msgOf = (e: unknown): string => (e instanceof Error ? e.message : String(e ?? ''))

/** The AdminError code carried in an error (or its message), also behind Electron's IPC prefix. */
export function adminErrorCode(e: unknown): AdminErrorCode | null {
  const m = TAG.exec(msgOf(e))
  return m ? (m[1] as AdminErrorCode) : null
}

const rawText = (e: unknown): string => msgOf(e).replace(/^Error invoking remote method '[^']*': (?:[A-Za-z]*Error: )?/, '').replace(TAG, '')

/** Display text: drops Electron's remote-method prefix, the `[code] ` tag and the server's attached detail; a coded
 * error is translated with `t` (default: the live UI translator; main passes `tMain`). */
export function adminErrorText(e: unknown, t?: ErrorT): string {
  const text = splitDetail(rawText(e)).text
  // A raw transport error (main's EngineHttpError) never reaches the UI in English.
  const http = ENGINE_HTTP_ERROR.exec(text.trim())
  return http ? (t ?? translateLive)('errors.admin.engineHttp', { status: http[1] }) : errorMessage(text, t)
}

/** The server's own words attached with `withDetail` ('' = none): for a hover title, never the main text. */
export function adminErrorDetail(e: unknown): string {
  return splitDetail(rawText(e)).detail
}

/** One bot's usage over the window (Bots > Usage). `daily` is sorted by date (local calendar day). */
export interface BotUsage {
  profile: string
  sessions: number
  toolCalls: number
  /** input + output tokens */
  tokens: number
  /** Actual cost when the provider reports one, else the estimate; 0 when the provider gives no cost. */
  costUsd: number
  daily: { date: string; tokens: number; costUsd: number }[]
  /** The profile's analytics call failed: the numbers are zero and mean nothing. */
  failed?: boolean
}
