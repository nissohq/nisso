// userData/browser-relay.json: the relay's port and, per profile, its 32-byte secret and browser id. Stable across
// restarts, since the browser-harness daemon keeps the url it started with. Readable only by the user.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { APP_PORTS, DEV_PORTS } from '../../shared/coexist'

export interface RelayProfile {
  secret: string
  browserId: string
  /** "Use the browser" as last set from the app (the engine config is re-read on top). */
  enabled?: boolean
}

export interface RelayConfig {
  port: number
  profiles: Record<string, RelayProfile>
}

/** Packaged app default; dev uses DEV_RELAY_PORT + slot * 10 (beside the MCP's 9131/9132). */
export const DEFAULT_RELAY_PORT = APP_PORTS.relay
export const DEV_RELAY_PORT = DEV_PORTS.relay

type Fsx = Pick<typeof fs, 'readFileSync' | 'writeFileSync' | 'chmodSync' | 'renameSync' | 'mkdirSync' | 'rmSync'>

const FILE = 'browser-relay.json'
const validPort = (p: unknown): p is number => typeof p === 'number' && Number.isInteger(p) && p > 0 && p < 65536
const validSecret = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s)
const validId = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{32}$/.test(s)

export function saveRelayConfig(userData: string, c: RelayConfig, fsx: Fsx = fs): void {
  const file = path.join(userData, FILE)
  const tmp = `${file}.${process.pid}.tmp`
  fsx.mkdirSync(userData, { recursive: true })
  try {
    fsx.writeFileSync(tmp, JSON.stringify(c), { mode: 0o600 })
    fsx.renameSync(tmp, file)
  } catch (e) {
    try {
      fsx.rmSync(tmp, { force: true })
    } catch {
      /* ignore */
    }
    throw e
  }
}

export function loadRelayConfig(userData: string, defaultPort: number, fsx: Fsx = fs): RelayConfig {
  let raw: Partial<RelayConfig> = {}
  try {
    const parsed = JSON.parse(fsx.readFileSync(path.join(userData, FILE), 'utf8'))
    if (parsed && typeof parsed === 'object') raw = parsed
  } catch {
    /* missing or broken: recreated */
  }
  const profiles: Record<string, RelayProfile> = {}
  for (const [name, p] of Object.entries(raw.profiles ?? {})) {
    if (p && validSecret(p.secret) && validId(p.browserId)) profiles[name] = { secret: p.secret, browserId: p.browserId, ...(p.enabled ? { enabled: true } : {}) }
  }
  const c: RelayConfig = { port: validPort(raw.port) ? raw.port : defaultPort, profiles }
  if (JSON.stringify(c) !== JSON.stringify(raw)) saveRelayConfig(userData, c, fsx)
  else {
    try {
      fsx.chmodSync(path.join(userData, FILE), 0o600)
    } catch {
      /* best effort */
    }
  }
  return c
}

/** The profile's entry, created (and saved by the caller) on first use. */
export function relayProfile(c: RelayConfig, profile: string): { entry: RelayProfile; created: boolean } {
  const have = c.profiles[profile]
  if (have) return { entry: have, created: false }
  const entry: RelayProfile = { secret: crypto.randomBytes(32).toString('hex'), browserId: crypto.randomBytes(16).toString('hex') }
  c.profiles[profile] = entry
  return { entry, created: true }
}
