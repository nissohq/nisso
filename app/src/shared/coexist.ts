// Coexistence: every machine- or user-global name and port the app uses, derived from the identity, so a renamed build
// of this codebase can run beside the original on one macOS account. Shared (main and renderer): no Node imports.
import { IDENTITY, type Identity } from './identity'

/** The fixed loopback ports and the Tailscale HTTPS port of one identity. */
export interface AppPorts {
  /** the app MCP server (falls back to a free port, persisted in userData/mcp.json) */
  mcp: number
  /** the bots' CDP relay (falls back to a free port, persisted in userData/browser-relay.json) */
  relay: number
  /** the phone bridge */
  mobile: number
  /** the published apps' server */
  apps: number
  /** the tailnet HTTPS port `tailscale serve` publishes the phone bridge on */
  tailscaleHttps: number
  /** the guests' server (bots shared with another machine) */
  sharing: number
  /** the tailnet HTTPS port it is published on */
  sharingHttps: number
  /** the guests' server's second door: what Tailscale Funnel leads to from the internet */
  sharingPublic: number
  /** the phone bridge's second door: the public listener the phone reaches without Tailscale (off until the owner switches it on) */
  mobilePublic: number
}

/** The predecessor app's fixed ports: it may still run on this Mac, so no identity uses them. */
export const LEGACY_PORTS: Readonly<AppPorts> = Object.freeze({ mcp: 9131, relay: 9137, mobile: 9781, apps: 9782, tailscaleHttps: 8781, sharing: 9785, sharingHttps: 8782, sharingPublic: 9786, mobilePublic: 9787 })

/** FNV-1a (32 bit): a stable hash of the identity name. */
function fnv1a(s: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h >>> 0
}

/** First and last port block of a namespaced identity: 19100..21090, clear of the predecessor and dev ports (91xx, 97xx-98xx). */
export const PORT_BLOCK_BASE = 19100
export const PORT_BLOCKS = 200

/** Ports of an identity: a block of ten derived from the name (base = 19100 + (fnv1a(name) % 200) * 10). Every port of the
 * block is taken, so a later one sits a whole number of block ranges above its neighbour. */
export function appPorts(id: Identity = IDENTITY): AppPorts {
  const base = PORT_BLOCK_BASE + (fnv1a(id.name) % PORT_BLOCKS) * 10
  return { mcp: base + 1, relay: base + 2, mobile: base + 3, apps: base + 4, tailscaleHttps: base + 5, sharing: base + 8, sharingHttps: base, sharingPublic: base + 8 + 2 * PORT_BLOCKS * 10, mobilePublic: base + 3 + 2 * PORT_BLOCKS * 10 }
}

/** Names this app writes into a (possibly shared) engine home, and other per-app names. */
export interface AppNames {
  /** the app MCP server's key under `mcp_servers.` in an engine config */
  appMcp: string
  /** the inbox-signals skill's folder and frontmatter name */
  signalSkill: string
  /** the author of the app's kanban comments */
  commentAuthor: string
  /** the default documents folder under ~/Documents, and its label */
  documentsFolder: string
  /** the chat upload staging dir under the OS temp dir */
  uploadsDir: string
  /** the dev build's userData folder */
  devUserData: string
  /** the fence language of a bot's inbox signal; each app reads only its own */
  signalFence: string
  /** prefix of the app's own env switches (`<prefix>DIAG`, `<prefix>DEV_SLOT`, …) */
  envPrefix: string
  /** prefix of the phone bridge's dev env switches (`<prefix>DEV`, `<prefix>PORT`) */
  mobileEnvPrefix: string
}

const envWord = (name: string) => name.toUpperCase().replace(/[^A-Z0-9]+/g, '_')

export function appNames(id: Identity = IDENTITY): AppNames {
  return {
    appMcp: `${id.name}-goals`,
    signalSkill: `${id.name}-inbox-signals`,
    commentAuthor: id.name,
    documentsFolder: id.productName,
    uploadsDir: `${id.name}-uploads`,
    devUserData: `${id.name}-dev`,
    signalFence: `${id.name}-signal`,
    envPrefix: `${envWord(id.name)}_`,
    mobileEnvPrefix: `${envWord(id.name)}_MOBILE_`
  }
}

/** Dev-build defaults (a dev run beside the packaged app; slot n shifts them by n*10). */
export interface DevPorts {
  mcp: number
  relay: number
  apps: number
  sharing: number
  sharingPublic: number
  mobilePublic: number
}

export function devPorts(id: Identity = IDENTITY): DevPorts {
  const p = appPorts(id)
  return { mcp: p.mcp + 5, relay: p.relay + 5, apps: p.apps + 5, sharing: p.sharing + PORT_BLOCKS * 10, sharingPublic: p.sharingPublic + PORT_BLOCKS * 10, mobilePublic: p.mobilePublic + PORT_BLOCKS * 10 }
}

export const DEV_PORTS: Readonly<DevPorts> = Object.freeze(devPorts())
export const APP_PORTS: Readonly<AppPorts> = Object.freeze(appPorts())
export const APP_NAMES: Readonly<AppNames> = Object.freeze(appNames())
