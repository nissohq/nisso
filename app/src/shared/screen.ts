// Shared contracts for the Screen tab: where the bot works, computer-use permissions and the step log.
// Imported by main and renderer: no Node imports.

/** "Where it works". The menu also shows a disabled "Own desktop · Later" row (display only, not a value). */
export type WorkPlace = 'auto' | 'browser' | 'local' | 'off'

/** The selectable places, in menu order. */
export const WORK_PLACES: readonly WorkPlace[] = ['auto', 'browser', 'local', 'off']

export interface PlaceToolsets {
  browser: boolean
  computer_use: boolean
}

/** Decision 7: Automatic = browser + computer_use, Browser only = browser, This Mac = computer_use, Off = neither. */
export function placeToToolsets(p: WorkPlace): PlaceToolsets {
  return { browser: p === 'auto' || p === 'browser', computer_use: p === 'auto' || p === 'local' }
}

/** The place the profile's current toolsets amount to (so it always agrees with Settings › Bots › Tools). */
export function toolsetsToPlace(t: PlaceToolsets): WorkPlace {
  if (t.browser && t.computer_use) return 'auto'
  if (t.browser) return 'browser'
  if (t.computer_use) return 'local'
  return 'off'
}

/** `GET /api/tools/computer-use/status`, as the app shows it. */
export interface CuaStatus {
  accessibility: boolean
  screenRecording: boolean
  driverVersion?: string
  osVersion?: string
  hint?: string
  /** ms epoch */
  checkedAt: number
}

/** One `computer_use` call in the step log; computed renderer-side from the chat messages. */
export interface ScreenStep {
  toolCallId: string
  action: string
  summary: string
  state: 'done' | 'running' | 'waiting' | 'error'
  /** ms epoch */
  at: number
  imagePath?: string
  approval?: 'once' | 'session' | 'always' | 'granted'
}

/** Which System Settings privacy pane `screenOpenSettings` opens. */
export type ScreenSettingsPane = 'screen' | 'accessibility' | 'microphone'

/** A screen hold in main (Take over): pushed on every change, shown as a banner in the bot's conversations. */
export interface ScreenHoldInfo {
  /** ms epoch: back to the bot at the latest (5 min idle, 2 min after the window closed). */
  endsAt: number
  /** computer_use approvals refused because of the hold. */
  refused: number
}
