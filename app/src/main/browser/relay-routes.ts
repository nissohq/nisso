// Pure request checks of the loopback CDP relay: path, Host, Origin, the per-profile secret, and which CDP methods a
// bot may send while the owner holds its browser. No Electron, no sockets: unit-tested on their own.
import crypto from 'node:crypto'
import { currentOwnerName } from '../prefs'

/** A route of `/cdp/<secret>/…`. The secret is checked separately (`SecretBook.profileOf`), never here. */
export type RelayRoute =
  | { kind: 'version'; secret: string }
  | { kind: 'list'; secret: string }
  | { kind: 'browser'; secret: string; id: string }
  | { kind: 'page'; secret: string; targetId: string }

const SECRET = /^[0-9a-f]{64}$/
const ID = /^[A-Za-z0-9_-]{1,64}$/

/**
 * Parses the raw request path (no percent-decoding: an encoded `/` or `.` never matches) of a relay request.
 * Anything but the five shapes below is null: `/cdp/<secret>/json/version`, `/cdp/<secret>/json[/list]`,
 * `/cdp/<secret>/devtools/browser/<id>`, `/cdp/<secret>/devtools/page/<targetId>`. A query string is ignored.
 */
export function parseRelayPath(rawUrl: string | undefined): RelayRoute | null {
  if (typeof rawUrl !== 'string' || !rawUrl.startsWith('/')) return null
  const path = rawUrl.split('?')[0]
  if (path.includes('%') || path.includes('\\') || path.includes('//')) return null
  const parts = path.split('/')
  if (parts[0] !== '' || parts[1] !== 'cdp') return null
  const secret = parts[2] ?? ''
  if (!SECRET.test(secret)) return null
  const rest = parts.slice(3)
  if (rest.some((p) => p === '.' || p === '..')) return null
  const at = rest.join('/')
  if (at === 'json/version') return { kind: 'version', secret }
  if (at === 'json' || at === 'json/list' || at === 'json/') return { kind: 'list', secret }
  if (rest.length === 3 && rest[0] === 'devtools' && ID.test(rest[2])) {
    if (rest[1] === 'browser') return { kind: 'browser', secret, id: rest[2] }
    if (rest[1] === 'page') return { kind: 'page', secret, targetId: rest[2] }
  }
  return null
}

/** DNS-rebinding guard: only our own loopback name and port. */
export function hostAllowed(host: string | undefined, port: number): boolean {
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`
}

/** A web page (any Origin header, `null` included) never reaches the relay; the engine's CDP clients send none. */
export function originAllowed(origin: string | string[] | undefined): boolean {
  return origin === undefined
}

/** Profile secrets (32 random bytes, hex) with a constant-time reverse lookup. */
export class SecretBook {
  constructor(private readonly entries: () => Record<string, string>) {}

  /** The profile whose secret this is, or null. Every stored secret is compared (constant time each). */
  profileOf(secret: string): string | null {
    const got = Buffer.from(secret)
    let hit: string | null = null
    for (const [profile, s] of Object.entries(this.entries())) {
      const want = Buffer.from(s)
      if (want.length === got.length && crypto.timingSafeEqual(want, got) && hit === null) hit = profile
    }
    return hit
  }
}

/**
 * What the bot may still read while the owner holds its browser. Nothing live: the relay answers these from a snapshot
 * taken when the hold began (the target list, and a still picture of the tab that was shown). Every other read
 * (DOM, accessibility tree, cookies, history, response bodies) would show what the owner is doing, so it is refused.
 */
export const HELD_READS: ReadonlySet<string> = new Set(['Page.captureScreenshot', 'Target.getTargets', 'Target.getTargetInfo', 'Browser.getVersion'])

/** Setup calls that change nothing on the page: attach/detach, discovery. */
const HELD_SETUP: ReadonlySet<string> = new Set([
  'Target.attachToTarget',
  'Target.detachFromTarget',
  'Target.setDiscoverTargets',
  'Target.setAutoAttach',
  'Browser.setDownloadBehavior'
])

/** Domains the bot may not even switch on during a hold: Fetch would pause the owner's own requests. */
const HELD_NO_ENABLE: ReadonlySet<string> = new Set(['Fetch'])

/**
 * While the owner holds the browser only setup, domain enable/disable (events stay withheld anyway) and the snapshot reads
 * pass; everything else (Input.*, Page.navigate/reload, Runtime.evaluate, DOM reads and writes, Network.getCookies,
 * Fetch.*, Target.create/close/activate, any unknown method) is refused. Deny by default.
 */
export function heldAllows(method: string): boolean {
  if (HELD_READS.has(method) || HELD_SETUP.has(method)) return true
  const m = /^([A-Z][A-Za-z]*)\.(enable|disable)$/.exec(method)
  if (!m) return false
  return m[2] === 'disable' || !HELD_NO_ENABLE.has(m[1])
}

/**
 * Debugger events the bot still gets while the owner holds the browser: only that the tab died. Network, Fetch, Page
 * (screencast frames, navigations), Runtime (console), DOM and every other event would show his activity (a login
 * POST carries the password), so they are dropped, not queued.
 */
export function heldEventAllowed(method: string): boolean {
  return method === 'Inspector.detached' || method === 'Inspector.targetCrashed'
}

/** The bot's answer while the owner holds its browser (English, instructive; a CDP error, so no reply-language line). */
export const heldRefusal = (): string =>
  `${currentOwnerName()} is using this tab right now. Wait until they hand it back, then re-read the page; do not try another browser or tool.`

/** The relay url of a profile (contains the secret: never log it). */
export function relayUrl(port: number, secret: string, browserId: string): string {
  return `ws://127.0.0.1:${port}/cdp/${secret}/devtools/browser/${browserId}`
}

/** For logs: the url with its secret masked. */
export const maskRelayUrl = (s: string): string => s.replace(/\/cdp\/[^/\s]+/g, '/cdp/<secret>')
