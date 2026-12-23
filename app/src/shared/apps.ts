// Published local web apps (bot-published static sites). Imported by main and renderer: no Node imports.
import { IDENTITY, allSchemes } from './identity'

export interface AppVersion {
  n: number
  /** unix seconds */
  createdAt: number
  note: string
  /** total bytes of the copied files */
  size: number
  files: number
  /** The loopback port of the bot's own service, which the page reaches under `LIVE_PATH`; absent: a page without live data. */
  service?: number
  /** Published on the other machine: `service` is a port there, never one of this machine. Each machine sets it for itself. */
  away?: true
}

export interface PublishedApp {
  slug: string
  title: string
  /** The engine profile (bot) that published it; slugs are bound to it */
  profile: string
  createdAt: number
  updatedAt: number
  currentVersion: number
  versions: AppVersion[]
}

/** What the page shows per card (the list adds live facts: url, thumbnail, desktop install). */
export interface PublishedAppView extends PublishedApp {
  /** http://127.0.0.1:<port>/apps/<slug>/ ; null while the server is not up */
  url: string | null
  /** data: URL of the current version's thumbnail, or null */
  thumbnail: string | null
  installed: boolean
}

/** `<app>/_live/<path>` is passed on to the app's service: the page itself may connect to nothing but its own address. */
export const LIVE_PATH = '_live'

export const APP_LIMITS = { maxBytes: 25 * 1024 * 1024, maxFiles: 500, keepVersions: 10 } as const

/** The primary URL scheme (`<scheme>://apps/<slug>`); the identity's legacy schemes are parsed too. */
export const APP_PROTOCOL = IDENTITY.scheme

/** `<scheme>://apps/<slug>[/v<n>]` (any of `allSchemes()`) -> slug and optional version; anything else null. */
export function parseAppUrl(raw: string): { slug: string; version?: number } | null {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return null
  }
  if (!allSchemes().some((s) => u.protocol === `${s}:`) || u.hostname !== 'apps') return null
  const m = /^\/([a-z0-9][a-z0-9-]{0,63})(?:\/v([1-9][0-9]{0,5}))?\/?$/.exec(u.pathname)
  if (!m) return null
  return m[2] ? { slug: m[1], version: Number(m[2]) } : { slug: m[1] }
}
