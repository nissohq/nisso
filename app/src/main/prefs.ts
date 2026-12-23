import { isLentBot, type LentBot } from '../shared/sharing-guest'
import { DOCS_PLACE_LABEL } from '../shared/docs'
import { OLD_DOCS_PLACE_LABEL } from '../shared/legacy-names'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isThemeSetting, type AppPrefs, type AppPrefsPatch, type DocumentRoot, type ThemeSetting } from '../shared/admin'
import { isEngineMode, isMemoryBackend, type EngineMode, type MemoryBackend } from '../shared/engine'
import { EDGE_GLASS_DEFAULT } from '../shared/edge'
import { isOnboardingStatus, type OnboardingStatus } from '../shared/onboarding'
import { isLanguageSetting, resolveLanguage, type Lang, type LanguageSetting } from '../shared/i18n/lang'
import { MAIN_BOT } from '../shared/main-bot'
import { isMemoryProfile } from '../shared/memory-view'
import { SHARE_PROFILE } from '../shared/sharing'
import type { StateFile } from './state-file'
import { assertNotEngineHome } from './engine-home-guard'
import { defaultOwnerName, userName } from './user-name'
import { ownerSlug } from '../shared/fold'
import { OWNER_OVERLAY } from '../shared/owner-overlay'
import { APP_NAMES } from '../shared/coexist'

/** App-level settings, persisted in userData/prefs.json (never under ~/.hermes). */
export interface PrefsData {
  notificationsEnabled: boolean
  loginItemConfigured: boolean
  /** The phone bridge (Phone access) was on at last quit; restored on start. */
  mobileEnabled: boolean
  /** The phone may also reach the Mac through the public door, without Tailscale on the phone (Settings › Phone). Off until the owner turns it on. */
  mobilePublic: boolean
  /** 'HH:MM' of the morning summary notification, '' = off. */
  briefTime: string
  /** Bot profile names hidden from the sidebar. */
  hiddenBots: string[]
  /** The bot a new conversation starts with (its profile); the main bot until the owner chooses. */
  primaryBot: string
  /** A lent bot the new-conversation button starts with instead; absent: the primary bot. */
  newChatBot?: LentBot
  /** Bots answer the questions that other bots ask. Absent: never chosen, counts as off, and stays absent so that a later default can apply. */
  botsAnswerQuestions?: boolean
  /** The kanban. Absent: never chosen, counts as on. */
  kanban?: boolean
  language: LanguageSetting
  /** Light, dark or the Mac's own setting (Settings › Appearance). */
  theme: ThemeSetting
  /** The tab at the side of the screen (Settings › Appearance). */
  edgeTab: boolean
  /** How see-through it is, 0 to 100. */
  edgeGlass: number
  /** 29: download a found app update in the background (Settings › Updates); default on. */
  autoDownloadUpdates: boolean
  /** Your name: how the app and the bots address the owner. */
  ownerName: string
  documentRoots: DocumentRoot[]
  /** Absent in files written before 26 (legacy); 1 from 26; 2 from 27 (engine). */
  prefsVersion: number
  /** 27: which engine the app runs on (null = not chosen yet, fresh install) and whether the built-in memory runs. */
  engine: EnginePrefs
  /** Round 24: bots the app paused (ms epoch, and the cron job ids it paused, which the resume switches back on). */
  pausedBots: Record<string, PausedBot>
  /** 28: the first-run wizard. Existing installs migrate to 'done' so they never see it. */
  onboarding: OnboardingPrefs
  /**
   * The slug of the legacy inbox tool aliases (`ask_<slug>`, …), frozen at the first load so a later rename never
   * changes the names existing bot skills call. A fresh install freezes `owner` (no aliases); an older file without
   * one freezes the slug of its owner name (stored or default). An install's overlay pin wins over it.
   */
  toolAliasSlug?: string
}

/** A stored alias slug: lowercase letters, digits and `_`. */
export const TOOL_ALIAS_SLUG = /^[a-z0-9]+(?:_[a-z0-9]+)*$/

/** The private overlay's pinned alias slug, if valid; none in the public build. */
function pinnedAliasSlug(): string | null {
  const pin = OWNER_OVERLAY.toolAliasSlug
  return typeof pin === 'string' && TOOL_ALIAS_SLUG.test(pin) ? pin : null
}

const percent = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? Math.round(Math.min(100, Math.max(0, v))) : null)

export interface OnboardingPrefs {
  status: OnboardingStatus
}

/** A valid stored status is kept, except 'done' without the built-in engine (a file that used the Mac's own engine):
 * the wizard has to set the built-in one up. Absent or invalid: 'pending' while no engine mode is chosen. */
function onboardingOf(v: unknown, mode: EngineMode | null): OnboardingPrefs {
  const s = v && typeof v === 'object' && !Array.isArray(v) ? (v as { status?: unknown }).status : undefined
  if (isOnboardingStatus(s) && !(s === 'done' && mode === null)) return { status: s }
  return { status: mode === null ? 'pending' : 'done' }
}

export interface EnginePrefs {
  mode: EngineMode | null
  /** The built-in engine's memory backend (default 'nisso'; the wizard and Settings › Engine set it). */
  memory: MemoryBackend
}

/** Spec §11: the 28-era boolean migrates by the memory pack (true + an active Hindsight pack → hindsight, true without
 * one → nisso, false → none); a valid backend is kept; anything else, and a fresh file, is nisso. An absent key in an
 * existing file meant the old default (true). */
function memoryOf(v: unknown, fresh: boolean, memoryPackActive: () => boolean): MemoryBackend {
  if (isMemoryBackend(v)) return v
  if (v === false) return 'none'
  if (fresh || (v !== true && v !== undefined)) return 'nisso'
  let hindsight = false
  try {
    hindsight = memoryPackActive()
  } catch {
    hindsight = false
  }
  return hindsight ? 'hindsight' : 'nisso'
}

/** The app runs only its own built-in engine. A file from a version that could use another one on the Mac ('external',
 * or any file before prefsVersion 2) reads as null: the wizard then runs once more and sets the built-in engine up. */
function engineOf(v: unknown, fresh: boolean, version: number | null, memoryPackActive: () => boolean): EnginePrefs {
  const e = v && typeof v === 'object' && !Array.isArray(v) ? (v as { mode?: unknown; memory?: unknown }) : {}
  const memory = memoryOf(e.memory, fresh, memoryPackActive)
  if (fresh) return { mode: null, memory }
  return { mode: version !== null && version >= 2 && e.mode === 'builtin' ? 'builtin' : null, memory }
}

export interface PausedBot {
  at: number
  jobs: string[]
}

function pausedOf(v: unknown): Record<string, PausedBot> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {}
  const out: Record<string, PausedBot> = {}
  for (const [k, e] of Object.entries(v as Record<string, unknown>)) {
    if (!k || !e || typeof e !== 'object') continue
    const x = e as { at?: unknown; jobs?: unknown }
    if (typeof x.at !== 'number' || !Number.isFinite(x.at)) continue
    out[k] = { at: x.at, jobs: names(x.jobs) }
  }
  return out
}

/** Where the defaults come from; injected so tests need neither Electron nor the real account. */
export interface PrefsEnv {
  home: string
  osLocale: () => string
  /** The account's full name (macOS `id -F`). */
  fullName: () => string
  /** 29: where an older prefs.json is copied (`prefs-v<n>.json`) before the load migrates it. Unset: no backup. */
  backupDir?: string
  /**
   * The install's pinned tool-alias slug: wins over the stored and derived one, always. Default: the private overlay's
   * (owner-overlay.ts), none in the public build. null = no pin (tests).
   */
  aliasSlugPin?: string | null
  /** Whether the built-in engine has an active Hindsight (memory) pack: only the boolean `engine.memory` migration asks
   * (spec §11). Default: none. */
  memoryPackActive?: () => boolean
}

/** Copies the stored file's raw bytes to `<dir>/prefs-v<stored ?? 0>.json` once. Never overwrites, never throws. */
function backupOlderPrefs(file: StateFile, dir: string, stored: number | null): void {
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.copyFileSync(file.path, path.join(dir, `prefs-v${stored ?? 0}.json`), fs.constants.COPYFILE_EXCL)
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'EEXIST') return
    console.warn('prefs backup failed:', e instanceof Error ? e.message : e)
  }
}

export const PREFS_VERSION = 2
const MAX_ROOTS = 20
const MAX_OWNER = 60

const isLanguage = (v: unknown): v is LanguageSetting => isLanguageSetting(v)

/** Trimmed, 1..60 characters; null otherwise. */
export function validOwnerName(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const t = v.trim()
  return t.length >= 1 && t.length <= MAX_OWNER ? t : null
}

const insideEngineHome = (p: string, home: string): boolean => {
  try {
    assertNotEngineHome(p, home)
    return false
  } catch {
    return true
  }
}

/** Absolute paths outside ~/.hermes, non-empty labels, at most 20, duplicates by path dropped (first wins); null when invalid. */
export function validDocumentRoots(v: unknown, home: string = os.homedir()): DocumentRoot[] | null {
  if (!Array.isArray(v) || v.length > MAX_ROOTS) return null
  const out: DocumentRoot[] = []
  const seen = new Set<string>()
  for (const r of v) {
    if (!r || typeof r !== 'object') return null
    const { label, path: p } = r as Partial<DocumentRoot>
    if (typeof label !== 'string' || !label.trim() || typeof p !== 'string' || !path.isAbsolute(p) || insideEngineHome(p, home)) return null
    const norm = path.resolve(p)
    if (seen.has(norm)) continue
    seen.add(norm)
    // Files written before the rename carry the old label.
    out.push({ label: label.trim() === OLD_DOCS_PLACE_LABEL ? DOCS_PLACE_LABEL : label.trim(), path: norm })
  }
  return out
}

/** A new install, and a file without usable places: only the app's documents folder. */
const freshRoots = (home: string): DocumentRoot[] => [{ label: APP_NAMES.documentsFolder, path: path.join(home, 'Documents', APP_NAMES.documentsFolder) }]

const names = (v: unknown): string[] => (Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === 'string' && x !== ''))] : [])

/** A profile's name that may be one of the owner's bots: not a share's, nor a bot of somebody else's. */
const lentBot = (b: LentBot): LentBot => ({ connection: b.connection, share: b.share })
const isOwnBot = (v: unknown): v is string => typeof v === 'string' && isMemoryProfile(v) && !SHARE_PROFILE.test(v)

export const BRIEF_TIME = /^([01]\d|2[0-3]):[0-5]\d$|^$/

const DEFAULTS: Omit<PrefsData, 'language' | 'ownerName' | 'documentRoots' | 'prefsVersion' | 'engine' | 'onboarding'> = { notificationsEnabled: true, loginItemConfigured: false, mobileEnabled: false, mobilePublic: false, briefTime: '08:00', hiddenBots: [], primaryBot: MAIN_BOT, pausedBots: {}, theme: 'system', edgeTab: true, edgeGlass: EDGE_GLASS_DEFAULT, autoDownloadUpdates: true }

export class Prefs {
  private data: PrefsData
  private readonly env: PrefsEnv

  constructor(
    private readonly file: StateFile,
    env: Partial<PrefsEnv> = {}
  ) {
    this.env = {
      home: env.home ?? os.homedir(),
      osLocale: env.osLocale ?? (() => Intl.DateTimeFormat().resolvedOptions().locale),
      fullName: env.fullName ?? userName,
      backupDir: env.backupDir,
      aliasSlugPin: env.aliasSlugPin === undefined ? pinnedAliasSlug() : env.aliasSlugPin,
      memoryPackActive: env.memoryPackActive
    }
    const raw = file.read<unknown>(null)
    const o = raw && typeof raw === 'object' ? (raw as Partial<PrefsData>) : {}
    // Only a missing file is a new install. A file without a numeric version, or one that cannot be parsed,
    // predates 26.
    const fresh = raw === null && !file.exists()
    const versioned = typeof o.prefsVersion === 'number'
    const stored = versioned ? (o.prefsVersion as number) : null
    if (this.env.backupDir && file.exists() && (stored === null || stored < PREFS_VERSION)) backupOlderPrefs(file, this.env.backupDir, stored)
    const home = this.env.home
    const engine = engineOf(o.engine, fresh, versioned ? (o.prefsVersion as number) : null, this.env.memoryPackActive ?? (() => false))
    this.data = {
      notificationsEnabled: typeof o.notificationsEnabled === 'boolean' ? o.notificationsEnabled : DEFAULTS.notificationsEnabled,
      loginItemConfigured: typeof o.loginItemConfigured === 'boolean' ? o.loginItemConfigured : DEFAULTS.loginItemConfigured,
      mobileEnabled: typeof o.mobileEnabled === 'boolean' ? o.mobileEnabled : DEFAULTS.mobileEnabled,
      mobilePublic: typeof o.mobilePublic === 'boolean' ? o.mobilePublic : DEFAULTS.mobilePublic,
      briefTime: typeof o.briefTime === 'string' && BRIEF_TIME.test(o.briefTime) ? o.briefTime : DEFAULTS.briefTime,
      hiddenBots: names(o.hiddenBots),
      primaryBot: isOwnBot(o.primaryBot) ? o.primaryBot : DEFAULTS.primaryBot,
      ...(isLentBot(o.newChatBot) ? { newChatBot: lentBot(o.newChatBot) } : {}),
      ...(typeof o.botsAnswerQuestions === 'boolean' ? { botsAnswerQuestions: o.botsAnswerQuestions } : {}),
      ...(typeof o.kanban === 'boolean' ? { kanban: o.kanban } : {}),
      // A new install starts in English (the setup does not ask); an older one without a choice keeps following the Mac.
      language: isLanguage(o.language) ? o.language : fresh ? 'en' : 'auto',
      theme: isThemeSetting(o.theme) ? o.theme : DEFAULTS.theme,
      edgeTab: typeof o.edgeTab === 'boolean' ? o.edgeTab : DEFAULTS.edgeTab,
      edgeGlass: percent(o.edgeGlass) ?? DEFAULTS.edgeGlass,
      autoDownloadUpdates: typeof o.autoDownloadUpdates === 'boolean' ? o.autoDownloadUpdates : DEFAULTS.autoDownloadUpdates,
      ownerName: validOwnerName(o.ownerName) ?? defaultOwnerName(this.env.fullName(), this.env.osLocale()),
      documentRoots: (versioned ? validDocumentRoots(o.documentRoots, home) : null) ?? freshRoots(home),
      prefsVersion: PREFS_VERSION,
      pausedBots: pausedOf(o.pausedBots),
      engine,
      onboarding: onboardingOf(o.onboarding, engine.mode)
    }
    // A new install has no bot skills calling an owner-named tool: its aliases are frozen off from the start.
    // An older install freezes its owner name's slug now, before any rename can happen.
    if (fresh) this.data.toolAliasSlug = 'owner'
    else this.data.toolAliasSlug = typeof o.toolAliasSlug === 'string' && TOOL_ALIAS_SLUG.test(o.toolAliasSlug) ? o.toolAliasSlug : ownerSlug(this.data.ownerName) || 'owner'
    // The first start fixes the state: later starts read a versioned file and never migrate again.
    if (JSON.stringify(raw) !== JSON.stringify(this.data)) this.file.write(this.data)
  }

  get(): PrefsData {
    const pausedBots = Object.fromEntries(Object.entries(this.data.pausedBots).map(([k, v]) => [k, { at: v.at, jobs: [...v.jobs] }]))
    return { ...this.data, hiddenBots: [...this.data.hiddenBots], documentRoots: this.data.documentRoots.map((r) => ({ ...r })), pausedBots, engine: { ...this.data.engine }, onboarding: { ...this.data.onboarding } }
  }

  setEngineMode(mode: EngineMode): void {
    if (!isEngineMode(mode)) return
    this.set({ engine: { ...this.data.engine, mode } })
  }

  setOnboardingStatus(status: OnboardingStatus): void {
    if (!isOnboardingStatus(status)) return
    this.set({ onboarding: { status } })
  }

  setEngineMemory(b: MemoryBackend): void {
    if (!isMemoryBackend(b)) return
    this.set({ engine: { ...this.data.engine, memory: b } })
  }

  /** Nobody has said a name yet: it is the one of the system's user. */
  ownerNameIsDefault(): boolean {
    return this.data.ownerName === defaultOwnerName(this.env.fullName(), this.env.osLocale())
  }

  /** The legacy tool-alias slug: the install's pin if it has one, else the one frozen in prefs at the first load. */
  toolAliasSlug(): string {
    return this.env.aliasSlugPin ?? (this.data.toolAliasSlug as string)
  }

  /** The home folder the defaults and the ~/.hermes guard are based on. */
  homeDir(): string {
    return this.env.home
  }

  /** The language in use: the setting resolved against the OS locale. */
  languageResolved(): Lang {
    return resolveLanguage(this.data.language, this.env.osLocale())
  }

  /** The primary bot has another name now. */
  botRenamed(from: string, to: string): void {
    // The main bot only gets another shown name.
    if (from !== MAIN_BOT && this.data.primaryBot === from) this.set({ primaryBot: to })
  }

  /** The primary bot is gone. A later bot of that name is another one. */
  botDeleted(name: string): void {
    if (this.data.primaryBot === name) this.set({ primaryBot: MAIN_BOT })
  }

  /** Whether a move keeps the file from changing now: what is set would be lost with the next start. */
  isHeldBack(): boolean {
    return this.file.isHeldBack()
  }

  set(patch: Partial<PrefsData>): void {
    this.data = { ...this.data, ...patch }
    this.file.write(this.data)
  }
}

/** First launch only, and never in dev: register the app as a hidden login item. */
export function configureLoginItemOnce(
  prefs: Prefs,
  isDev: boolean,
  setLoginItemSettings: (s: { openAtLogin: boolean; openAsHidden: boolean }) => void
): void {
  if (isDev || prefs.get().loginItemConfigured) return
  setLoginItemSettings({ openAtLogin: true, openAsHidden: true })
  prefs.set({ loginItemConfigured: true })
}

/** Launched by the login item: create the window but keep it hidden (tray + notifications still run). */
export function startHidden(settings: { wasOpenedAtLogin?: boolean } | undefined): boolean {
  return settings?.wasOpenedAtLogin === true
}

/** The system login item; `available` is false unless packaged and installed in /Applications. */
export interface LoginItemPort {
  available: boolean
  get(): boolean
  set(openAtLogin: boolean): void
}

const ownerNameListeners = new Set<() => void>()

/** Texts that carry the owner's name outside a prompt built per call (the inbox-signals skill) rewrite themselves. */
export function onOwnerNameChanged(fn: () => void): () => void {
  ownerNameListeners.add(fn)
  return () => void ownerNameListeners.delete(fn)
}

/** The owner's switches that the engine and the other machine follow too, with what counts while nobody has chosen. */
const SWITCHES = { botsAnswerQuestions: false, kanban: true } as const
type SwitchName = keyof typeof SWITCHES

const isOn = (prefs: Prefs, name: SwitchName): boolean => prefs.get()[name] ?? SWITCHES[name]

const switchListeners: Record<SwitchName, Set<() => void>> = { botsAnswerQuestions: new Set(), kanban: new Set() }
const onSwitch = (name: SwitchName) => (fn: () => void): (() => void) => {
  switchListeners[name].add(fn)
  return () => void switchListeners[name].delete(fn)
}

/** The switch of bots answering each other's questions changed: the skill and the engine's file are written again. */
export const onBotsAnswerChanged = onSwitch('botsAnswerQuestions')
/** The kanban was turned on or off: the engine's file is written again, and the projects get their boards. */
export const onKanbanChanged = onSwitch('kanban')

/** Saves the switch; the listeners hear only a real change. */
function setSwitch(prefs: Prefs, name: SwitchName, on: boolean): void {
  const before = isOn(prefs, name)
  prefs.set({ [name]: on })
  if (on !== before) for (const fn of switchListeners[name]) fn()
}

export interface SyncedSwitch {
  get(): boolean | null
  set(on: boolean): void
}

/**
 * A switch for the sync between two machines; null: never used here. With `app` (the Mac) it is set as Settings does it, so
 * that an open window follows; the server has no settings of its own.
 */
const syncedSwitch = (name: SwitchName) => (prefs: Prefs, app?: Pick<AppPrefsController, 'set'>): SyncedSwitch => ({
  get: () => prefs.get()[name] ?? null,
  set(on) {
    // The file would keep the old value, and that would later count as the owner's change. The next pass tries again.
    if (prefs.isHeldBack()) throw new Error('the settings cannot be saved during a move')
    if (app) app.set({ [name]: on })
    else setSwitch(prefs, name, on)
  }
})
export const questionsSwitch = syncedSwitch('botsAnswerQuestions')
export const kanbanSwitch = syncedSwitch('kanban')

/**
 * The owner's name and language for the sync between two machines. A server that nobody has told them (its name is still
 * the one of its system user) has none of its own, and takes the Mac's.
 */
export const ownerSetting = (prefs: Prefs, app?: Pick<AppPrefsController, 'set'>) => ({
  get: () => (!app && prefs.ownerNameIsDefault() ? null : { name: prefs.get().ownerName, language: prefs.languageResolved() }),
  set(v: { name: unknown; language: unknown }): boolean {
    if (prefs.isHeldBack()) throw new Error('the settings cannot be saved during a move')
    const name = validOwnerName(v.name)
    const language = v.language
    if (name === null || (language !== 'hu' && language !== 'en')) return false
    // A language that follows the system stays so while it gives the same one.
    const patch = { ownerName: name, ...(language === prefs.languageResolved() ? {} : { language }) } as const
    if (app) app.set(patch)
    else {
      const renamed = prefs.get().ownerName !== name
      prefs.set(patch)
      if (renamed) for (const fn of ownerNameListeners) fn()
    }
    return true
  }
})

/** The Settings tab's app prefs: notifications live in prefs.json, the login item in the system. */
export function createAppPrefs(prefs: Prefs, login: LoginItemPort, onLanguage?: (lang: Lang) => void, migratedFrom: () => { from: string; at: number } | null = () => null, onTheme?: (theme: ThemeSetting) => void, onChanged?: (p: AppPrefs) => void) {
  const get = (): AppPrefs => {
    const d = prefs.get()
    return {
      launchAtLogin: login.available ? login.get() : false,
      launchAtLoginAvailable: login.available,
      notificationsEnabled: d.notificationsEnabled,
      briefTime: d.briefTime,
      hiddenBots: d.hiddenBots,
      primaryBot: d.primaryBot,
      ...(d.newChatBot ? { newChatBot: d.newChatBot } : {}),
      ...(d.botsAnswerQuestions === undefined ? {} : { botsAnswerQuestions: d.botsAnswerQuestions }),
      kanban: isOn(prefs, 'kanban'),
      language: d.language,
      languageResolved: prefs.languageResolved(),
      ownerName: d.ownerName,
      documentRoots: d.documentRoots,
      engineMode: d.engine.mode,
      onboardingStatus: d.onboarding.status,
      migratedFrom: migratedFrom(),
      theme: d.theme,
      edgeTab: d.edgeTab,
      edgeGlass: d.edgeGlass
    }
  }
  const set = (patch: AppPrefsPatch): AppPrefs => {
    const p = patch && typeof patch === 'object' ? patch : {}
    const langBefore = prefs.languageResolved()
    const ownerBefore = prefs.get().ownerName
    if (isLanguage(p.language)) prefs.set({ language: p.language })
    const owner = validOwnerName(p.ownerName)
    if (owner !== null) prefs.set({ ownerName: owner })
    const roots = validDocumentRoots(p.documentRoots, prefs.homeDir())
    if (roots !== null) prefs.set({ documentRoots: roots })
    if (typeof p.notificationsEnabled === 'boolean') prefs.set({ notificationsEnabled: p.notificationsEnabled })
    if (typeof p.briefTime === 'string' && BRIEF_TIME.test(p.briefTime)) prefs.set({ briefTime: p.briefTime })
    if (Array.isArray(p.hiddenBots)) prefs.set({ hiddenBots: names(p.hiddenBots) })
    // The last choice counts: an own bot takes the place of a lent one.
    if (isOwnBot(p.primaryBot)) prefs.set({ primaryBot: p.primaryBot, newChatBot: undefined })
    if (isLentBot(p.newChatBot)) prefs.set({ newChatBot: lentBot(p.newChatBot) })
    for (const name of Object.keys(SWITCHES) as SwitchName[]) {
      const on = p[name]
      if (typeof on === 'boolean') setSwitch(prefs, name, on)
    }
    if (isThemeSetting(p.theme) && p.theme !== prefs.get().theme) {
      prefs.set({ theme: p.theme })
      onTheme?.(p.theme)
    }
    if (typeof p.edgeTab === 'boolean') prefs.set({ edgeTab: p.edgeTab })
    const glass = percent(p.edgeGlass)
    if (glass !== null) prefs.set({ edgeGlass: glass })
    if (typeof p.launchAtLogin === 'boolean' && login.available) {
      login.set(p.launchAtLogin)
      prefs.set({ loginItemConfigured: true })
    }
    const langAfter = prefs.languageResolved()
    if (langAfter !== langBefore) onLanguage?.(langAfter)
    if (prefs.get().ownerName !== ownerBefore) for (const fn of ownerNameListeners) fn()
    const now = get()
    onChanged?.(now)
    return now
  }
  return { get, set }
}

let current: Prefs | null = null

/** services.ts registers the app's one Prefs; other main modules read the owner and language through it. */
export function setCurrentPrefs(prefs: Prefs): void {
  current = prefs
}

/** Your name for prompts and notifications. */
export function currentOwnerName(): string {
  return current ? current.get().ownerName : defaultOwnerName(userName(), Intl.DateTimeFormat().resolvedOptions().locale)
}

let unregisteredSlug: string | null = null

/**
 * The slug of the legacy inbox tool aliases (Prefs.toolAliasSlug). Without app prefs: the install's pin, else the
 * owner name's slug frozen at the first call (never recomputed).
 */
export function currentToolAliasSlug(): string {
  if (typeof current?.toolAliasSlug === 'function') return current.toolAliasSlug()
  return pinnedAliasSlug() ?? (unregisteredSlug ??= ownerSlug(currentOwnerName()) || 'owner')
}

/** The document roots (Files / Documents places, publish roots, project names), for main modules. */
export function currentDocumentRoots(): DocumentRoot[] {
  return current ? current.get().documentRoots : []
}

/** Whether bots answer each other's questions: off until the owner turns it on. */
export function currentBotsAnswerQuestions(): boolean {
  return current ? isOn(current, 'botsAnswerQuestions') : SWITCHES.botsAnswerQuestions
}

/** Whether there is a kanban: on until the owner turns it off. */
export function currentKanban(): boolean {
  return current ? isOn(current, 'kanban') : SWITCHES.kanban
}

/** The UI language in use, for main-side copy (notifications, tray, prompts). */
export function currentLanguage(): Lang {
  return current ? current.languageResolved() : resolveLanguage('auto', Intl.DateTimeFormat().resolvedOptions().locale)
}

export type AppPrefsController = ReturnType<typeof createAppPrefs>
