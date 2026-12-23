// The app's self-update loop (29), around an injected updater port: the DMG port (dmg-port.ts: a JSON feed on GitHub
// Releases, the DMG downloaded and verified, the bundle swapped by a detached script) in the app, a fake in tests. First
// check 30 s after start, then every 6 h; downloads in the background when automatic download is on, and installs only
// on the explicit restart click (never on a plain quit). Dev builds never check. A failed check (offline, GitHub down)
// is quiet: phase 'error', no banner, and the next tick simply tries again.
import { IDLE_UPDATE_STATE, type UpdateNotes, type UpdateState } from '../../shared/updates'
import { LocalizedError } from '../../shared/i18n/errors'

export const FIRST_CHECK_MS = 30_000
export const CHECK_EVERY_MS = 6 * 60 * 60_000

type UpdaterEvent = 'checking-for-update' | 'update-available' | 'update-not-available' | 'download-progress' | 'update-downloaded' | 'error'

/** What an install did: the app quits and the bundle is swapped, or the DMG was opened for the user to drag. */
export type InstallOutcome = 'installing' | 'manual'

export interface UpdaterPort {
  autoDownload: boolean
  autoInstallOnAppQuit: boolean
  allowDowngrade: boolean
  allowPrerelease: boolean
  checkForUpdates(): Promise<unknown>
  /** Downloads the update the last check found (when autoDownload is off). */
  downloadUpdate?(): Promise<unknown>
  /** `beforeQuit` runs right before the port quits the app (not at all when it falls back to a manual install). */
  quitAndInstall(beforeQuit?: () => void): void | Promise<InstallOutcome>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(ev: UpdaterEvent, cb: (arg?: any) => void): void
}

export interface UpdateControllerDeps {
  port: UpdaterPort
  packaged: boolean
  /** The running app's version. */
  current?: string
  /** A bot turn runs: restarting now would cut it off, so `restart` asks first. */
  busy: () => boolean
  notesUrl: (version: string) => string | null
  onState: (s: UpdateState) => void
  /** The stored "Download updates automatically" preference (default on) and its setter. */
  autoDownload?: () => boolean
  saveAutoDownload?: (on: boolean) => void
  /** Called right before the app quits to install: the app marks itself as quitting, so the main window's close
   * handler (which only hides the window otherwise) lets the quit through. */
  beforeInstall?: () => void
  /** Quits the app and starts it again as it is (a new engine waits for the next launch). */
  relaunch?: () => void
  now?: () => number
  setTimer?: typeof setTimeout
  setRepeat?: typeof setInterval
}

export interface UpdateController {
  start(): void
  stop(): void
  state(): UpdateState
  /** A check now (Settings › Updates); ignored while one runs, while downloading and once ready. */
  check(): UpdateState
  /** Downloads an available update (automatic download off). */
  download(): UpdateState
  setAutoDownload(on: boolean): UpdateState
  /** A new engine for this app was downloaded: a restart switches to it. */
  engineReady(): void
  restart(opts?: { force?: boolean }): 'restarting' | 'confirm' | 'not-ready'
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object'

const versionOf = (info: unknown): string | null => {
  const v = info && typeof info === 'object' ? (info as { version?: unknown }).version : undefined
  return typeof v === 'string' && v ? v : null
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '') : [])

const notesOf = (info: unknown): UpdateNotes | null => {
  const n = info && typeof info === 'object' ? (info as { notes?: unknown }).notes : undefined
  if (!n || typeof n !== 'object') return null
  const notes = { hu: strings((n as { hu?: unknown }).hu), en: strings((n as { en?: unknown }).en) }
  return notes.hu.length || notes.en.length ? notes : null
}

const percentOf = (info: unknown): number | null => {
  const p = info && typeof info === 'object' ? (info as { percent?: unknown }).percent : undefined
  return typeof p === 'number' && Number.isFinite(p) ? Math.max(0, Math.min(100, Math.round(p))) : null
}

export function createUpdateController(d: UpdateControllerDeps): UpdateController {
  const now = d.now ?? Date.now
  let state: UpdateState = { ...IDLE_UPDATE_STATE, current: d.current ?? '', autoDownload: d.autoDownload?.() ?? true, enabled: d.packaged }
  let started = false
  let wired = false
  let installing = false
  let first: ReturnType<typeof setTimeout> | null = null
  let repeat: ReturnType<typeof setInterval> | null = null

  const set = (next: UpdateState): void => {
    state = next
    d.onState({ ...state })
  }
  const failed = (): void => {
    // Once an update is downloaded it stays installable; a later failed check does not hide it.
    if (state.phase === 'ready') return
    set({ ...state, phase: 'error', percent: null, checkedAt: now(), error: new LocalizedError('updates.checkFailed').message })
  }

  const check = (): void => {
    if (!d.packaged || state.phase === 'ready' || state.phase === 'checking' || state.phase === 'downloading') return
    wire()
    d.port
      .checkForUpdates()
      // A check that ended without an event must not leave 'checking' stuck (it would block every later tick).
      .then(() => state.phase === 'checking' && set({ ...state, phase: 'idle', checkedAt: now() }), failed)
  }

  const wire = (): void => {
    if (wired) return
    wired = true
    const p = d.port
    p.autoDownload = state.autoDownload
    // Ruling I6: never install on a plain quit; only the explicit restart click installs.
    p.autoInstallOnAppQuit = false
    p.allowDowngrade = false
    p.allowPrerelease = false
    p.on('checking-for-update', () => state.phase !== 'ready' && set({ ...state, phase: 'checking', error: null }))
    p.on('update-available', (info) => {
      const version = versionOf(info)
      set({
        ...state,
        phase: p.autoDownload ? 'downloading' : 'available',
        version,
        notesUrl: version ? d.notesUrl(version) : null,
        notes: notesOf(info),
        percent: p.autoDownload ? 0 : null,
        part: 'app',
        engineLater: false,
        checkedAt: now(),
        error: null,
        manual: false
      })
    })
    p.on('update-not-available', () => state.phase !== 'ready' && set({ ...state, phase: 'idle', version: null, notesUrl: null, notes: null, percent: null, checkedAt: now(), error: null }))
    p.on('download-progress', (info) => {
      if (state.phase === 'ready') return
      set({ ...state, phase: 'downloading', percent: percentOf(info) ?? state.percent ?? 0, part: isObject(info) && info.part === 'engine' ? 'engine' : 'app', error: null })
    })
    p.on('update-downloaded', (info) => {
      const version = versionOf(info) ?? state.version
      set({ ...state, phase: 'ready', version, notesUrl: version ? d.notesUrl(version) : null, notes: notesOf(info) ?? state.notes, percent: null, engineLater: isObject(info) && info.engineLater === true, error: null })
    })
    p.on('error', failed)
  }

  const download = (): void => {
    if (state.phase !== 'available' || !d.port.downloadUpdate) return
    set({ ...state, phase: 'downloading', percent: 0, part: 'app', error: null })
    d.port.downloadUpdate().catch(failed)
  }

  return {
    start() {
      if (!d.packaged || started) return
      started = true
      wire()
      const setTimer = d.setTimer ?? setTimeout
      const setRepeat = d.setRepeat ?? setInterval
      first = setTimer(() => {
        first = null
        check()
        repeat = setRepeat(check, CHECK_EVERY_MS)
      }, FIRST_CHECK_MS)
    },
    stop() {
      if (first) clearTimeout(first)
      if (repeat) clearInterval(repeat)
      first = null
      repeat = null
      started = false
    },
    state: () => ({ ...state }),
    check() {
      check()
      return { ...state }
    },
    download() {
      download()
      return { ...state }
    },
    setAutoDownload(on) {
      if (on !== state.autoDownload) {
        d.saveAutoDownload?.(on)
        d.port.autoDownload = on
        set({ ...state, autoDownload: on })
        if (on) download()
      }
      return { ...state }
    },
    engineReady() {
      set({ ...state, engineReady: true })
    },
    restart(opts) {
      const engineOnly = state.phase !== 'ready' && state.engineReady && !!d.relaunch
      if (state.phase !== 'ready' && !engineOnly) return 'not-ready'
      if (d.busy() && !opts?.force) return 'confirm'
      if (installing) return 'restarting'
      installing = true
      if (engineOnly) {
        set({ ...state, installing: true, error: null })
        d.relaunch?.()
        return 'restarting'
      }
      // Copying and verifying takes a while before the window closes: the button must show it at once.
      set({ ...state, installing: true, error: null })
      const beforeQuit = () => d.beforeInstall?.()
      let outcome: ReturnType<UpdaterPort['quitAndInstall']> | Promise<never>
      try {
        outcome = d.port.quitAndInstall(beforeQuit)
      } catch (e) {
        outcome = Promise.reject(e)
      }
      Promise.resolve(outcome)
        .then(
          (outcome) => {
            // 'installing': the app is quitting and the script owns the staged copy; a second click must not touch it.
            if (outcome !== 'manual') return
            installing = false
            set({ ...state, installing: false, manual: true, error: null })
          },
          (e) => {
            installing = false
            console.error('Update install failed:', e instanceof Error ? e.message : e)
            set({ ...state, installing: false, error: new LocalizedError('updates.installFailed').message })
          }
        )
      return 'restarting'
    }
  }
}
