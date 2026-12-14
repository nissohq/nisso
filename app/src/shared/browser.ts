// Shared contracts for the Browser tab: the per-bot embedded browser, takeover and its timers.
// Imported by main and renderer: no Node imports.

/** Who drives the bot's browser: the bot, or the owner (implicitly by input, or explicitly with Take over). */
export type BrowserControl = 'bot' | 'user-implicit' | 'user-explicit'

export interface BrowserTab {
  id: string
  title: string
  url: string
  loading: boolean
  active: boolean
}

export type TakeoverKind = 'sign_in' | 'captcha' | 'payment' | 'other'
export type TakeoverOutcome = 'done' | 'skipped' | 'vault' | 'expired'
/** What the owner may answer; `expired` only comes from the timer. */
export type TakeoverAnswer = Exclude<TakeoverOutcome, 'expired'>

/** A bot's `request_takeover` (app MCP tool). */
export interface TakeoverRequest {
  id: string
  profile: string
  sessionId?: string
  kind: TakeoverKind
  /** ≤ 300 characters */
  instruction: string
  site?: string
  /** ms epoch */
  createdAt: number
  /** ms epoch */
  expiresAt: number
  status: 'pending' | TakeoverOutcome
}

export interface BrowserState {
  profile: string
  /** "Use the browser": browser toolset + browser.cdp_url. */
  enabled: boolean
  /** The engine uses another browser (a live `/browser connect` or BROWSER_CDP_URL): the tab warns, the app does not overwrite. */
  overridden?: 'connect' | 'env'
  tabs: BrowserTab[]
  control: BrowserControl
  /** ms epoch when a user hold falls back to the bot. */
  holdEndsAt?: number
  /** Last bot mouse position (from the relay's Input.dispatchMouseEvent), view coordinates. */
  botCursor?: { x: number; y: number }
  takeover?: TakeoverRequest
  /** While an HTML layer covers the panel (`browserFreeze`): a still picture (data URL) of the page in place of the native view. */
  frozen?: string
}

/** The panel's rectangle in window coordinates, for `browserAttach`. */
export interface BrowserRect {
  x: number
  y: number
  width: number
  height: number
}

export type BrowserNavOp = 'back' | 'forward' | 'reload'
export type BrowserTabOp = { op: 'new' } | { op: 'select'; id: string } | { op: 'close'; id: string }

/** Implicit hold: the owner's own input; back to the bot after this long without input. */
export const HOLD_IMPLICIT_MS = 8_000
/** Explicit hold (Take over): back to the bot after this long idle. */
export const HOLD_EXPLICIT_IDLE_MS = 300_000
/** Grace after the window closes during a hold. */
export const HOLD_CLOSE_GRACE_MS = 120_000
/** Tabs per profile. */
export const MAX_TABS = 8
/** A takeover request expires after 30 minutes. */
export const TAKEOVER_TTL_MS = 1_800_000
