// App self-update state (29). Imported by main and renderer: no Node imports.

/**
 * idle: nothing newer known (or not checked yet); checking: a check runs; available: a newer version is known but not
 * downloaded (automatic download is off); downloading: the DMG is coming; ready: downloaded and verified, a restart
 * installs it; error: the last check or download failed (quiet: the next tick retries).
 */
export type UpdatePhase = 'idle' | 'checking' | 'available' | 'downloading' | 'ready' | 'error'

/** Release notes of a version in both UI languages (the renderer picks one). */
export interface UpdateNotes {
  hu: string[]
  en: string[]
}

export interface UpdateState {
  phase: UpdatePhase
  /** The new version once known (available / downloading / ready). */
  version: string | null
  /** The release page of that version on GitHub. */
  notesUrl: string | null
  /** A LocalizedError wire string (`updates.checkFailed`, `updates.installFailed`). */
  error: string | null
  /** The running app's version. */
  current: string
  /** Download progress 0–100 while downloading; null otherwise. */
  percent: number | null
  /** What is being downloaded: the app itself, then the engine it needs. */
  part: 'app' | 'engine'
  /** The update is ready, but its engine could not be downloaded: the new app fetches it and asks for one more restart. */
  engineLater: boolean
  /** The running app's own new engine was downloaded after its start: a restart switches to it. */
  engineReady: boolean
  /** When the last check finished (ms epoch); null before the first one. */
  checkedAt: number | null
  /** What changed in `version`; null when the feed has no notes. */
  notes: UpdateNotes | null
  /** Download a found update in the background (Settings › Updates). */
  autoDownload: boolean
  /** False in a dev build or one without a release feed: nothing is ever checked. */
  enabled: boolean
  /** The app could not replace itself (its folder is not writable): the DMG was opened for the user to drag. */
  manual: boolean
  /** The restart was pressed: the new version is being put in place and the app is about to quit. */
  installing: boolean
}

export const IDLE_UPDATE_STATE: UpdateState = {
  phase: 'idle',
  version: null,
  notesUrl: null,
  error: null,
  current: '',
  percent: null,
  part: 'app',
  engineLater: false,
  engineReady: false,
  checkedAt: null,
  notes: null,
  autoDownload: true,
  enabled: false,
  manual: false,
  installing: false
}

/** The notes in the UI language (Hungarian when that list is empty). */
export function notesFor(notes: UpdateNotes | null, lang: string): string[] {
  if (!notes) return []
  const own = lang === 'en' ? notes.en : notes.hu
  return own.length ? own : lang === 'en' ? notes.hu : notes.en
}

/** Strict `MAJOR.MINOR.PATCH` (no prerelease, no build, no leading zeros): safe to use in a file name. */
export const PLAIN_SEMVER = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/

/** -1 / 0 / 1; null when either is not a plain semver. */
export function compareVersions(a: string, b: string): number | null {
  const pa = PLAIN_SEMVER.exec(a)
  const pb = PLAIN_SEMVER.exec(b)
  if (!pa || !pb) return null
  for (let i = 1; i <= 3; i++) {
    const d = Number(pa[i]) - Number(pb[i])
    if (d !== 0) return d > 0 ? 1 : -1
  }
  return 0
}

/** True only when `candidate` is a plain semver strictly greater than `current`. */
export const isNewer = (candidate: string, current: string): boolean => compareVersions(candidate, current) === 1
