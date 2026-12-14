import fs from 'node:fs'
import { join } from 'node:path'
import { isMap, parseDocument } from 'yaml'
import type { GatewayOwner } from '../../shared/sync'

/**
 * Messaging bots poll from exactly one machine (spec 2026-12-12 §8). Layer 1: the hub's owner table; the non-owner
 * switches the platform off for that bot (`platforms.<platform>.enabled: false`, which the engine's gateway honours over
 * the token in the env: gateway/config_env.py at v0.23.6). Layer 2: a handover needs the current owner to let go.
 * Layer 3 (conflict-watch.ts): a 409 in the gateway log.
 */

/** A messaging platform that is switched on for a bot on this machine. */
export interface LocalPlatform {
  profile: string
  platform: string
  enabled: boolean
}

/** One file of a bot's pairing dir (approved chat users of a platform): travels with the gateway on a handover. */
export interface PairingFile {
  /** The path relative to the profile home: `platforms/pairing/telegram-approved.json` or the older `pairing/…`. */
  rel: string
  content: string
}

/** What this machine does to its own platforms. */
export interface LocalGateway {
  list(): Promise<LocalPlatform[]>
  /** Live: the engine writes the switch and its running gateway applies it (PUT /api/messaging/platforms/<id>). */
  setEnabled(profile: string, platform: string, on: boolean): Promise<void>
  readPairing(profile: string, platform: string): PairingFile[]
  writePairing(profile: string, platform: string, files: PairingFile[]): void
}

export type HandoverResult =
  | { state: 'committed'; owner: GatewayOwner; pairing: PairingFile[] }
  | { state: 'pending'; owner: GatewayOwner }
  | { state: 'stale'; owner: GatewayOwner | null }

/** The hub as this machine reaches it: over HTTP from the Mac, in process on the VPS. */
export interface GatewayHub {
  owners(): Promise<GatewayOwner[]>
  claim(profile: string, platform: string): Promise<GatewayOwner>
  /** Moves a platform to `to`. Committed at once when the hub's own machine is the one letting go. */
  handover(profile: string, platform: string, to: string, epoch: number): Promise<HandoverResult>
  /** The current owner let go of a pending handover: the hub commits it (with the pairing files for the new owner). */
  release(profile: string, platform: string, epoch: number, pairing: PairingFile[]): Promise<GatewayOwner | null>
  /** A takeover the owner asked for while the old owner was unreachable (button only, never automatic). */
  force(profile: string, platform: string, epoch: number): Promise<GatewayOwner | null>
  /** The hub machine's pairing files of a platform it let go of (the new owner fetches them once). */
  pairing(profile: string, platform: string): Promise<PairingFile[]>
  /** The owner's selected machine (the switcher): every messaging bot runs there. */
  active(): Promise<{ machine: string; epoch: number } | null>
  setActive(machine: string): Promise<number>
}

const key = (profile: string, platform: string): string => `${profile}\u0000${platform}`
export const ownerMap = (owners: GatewayOwner[]): Map<string, GatewayOwner> => new Map(owners.map((o) => [key(o.profile, o.platform), o]))
export const ownerOf = (owners: GatewayOwner[], profile: string, platform: string): GatewayOwner | undefined => ownerMap(owners).get(key(profile, platform))

// ---- the last known owners (start gate fallback) ----

export const OWNERS_CACHE = 'gateway-owners.json'

export interface OwnerCache {
  owners: GatewayOwner[]
  /** Takeovers made with the hub unreachable: told to the hub first when it answers again. */
  forced: GatewayOwner[]
  at: number
  /** The selected machine at the last contact. */
  active?: string | null
  activeEpoch?: number | null
  /** A switch back to this machine made with the hub unreachable (by hand): set on the hub first. */
  forcedActive?: string | null
}

export function readOwnerCache(syncDir: string): OwnerCache {
  try {
    const c = JSON.parse(fs.readFileSync(join(syncDir, OWNERS_CACHE), 'utf8')) as Partial<OwnerCache>
    return {
      owners: Array.isArray(c.owners) ? c.owners : [],
      forced: Array.isArray(c.forced) ? c.forced : [],
      at: typeof c.at === 'number' ? c.at : 0,
      active: typeof c.active === 'string' ? c.active : null,
      activeEpoch: typeof c.activeEpoch === 'number' ? c.activeEpoch : null,
      forcedActive: typeof c.forcedActive === 'string' ? c.forcedActive : null
    }
  } catch {
    return { owners: [], forced: [], at: 0 }
  }
}

export function writeOwnerCache(syncDir: string, c: OwnerCache): void {
  fs.mkdirSync(syncDir, { recursive: true, mode: 0o700 })
  const file = join(syncDir, OWNERS_CACHE)
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(c), { mode: 0o600 })
  fs.renameSync(tmp, file)
}

/** The owners this machine acts on: the hub's, with its own unconfirmed takeovers on top. */
export function effectiveOwners(c: OwnerCache): GatewayOwner[] {
  const m = ownerMap(c.owners)
  for (const f of c.forced) m.set(key(f.profile, f.platform), f)
  return [...m.values()]
}

// ---- the start gate: before the gateway starts, straight into config.yaml ----

const PLATFORM = /^[a-z][a-z0-9_]{0,40}$/

/**
 * Writes `platforms.<platform>.enabled: false` into a bot's config.yaml for every platform another machine owns
 * (comments and order kept). Runs before the gateway starts, so it never polls one of them even once. True when the
 * file changed.
 */
export function disableInConfig(profileHome: string, platforms: string[]): boolean {
  const file = join(profileHome, 'config.yaml')
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return false
  }
  const doc = parseDocument(text)
  if (doc.errors.length) return false
  // An empty or non-map file names no platform: nothing to switch off.
  if (!isMap(doc.contents)) return false
  let changed = false
  for (const p of platforms) {
    if (!PLATFORM.test(p)) continue
    if (doc.getIn(['platforms', p, 'enabled']) === false) continue
    doc.setIn(['platforms', p, 'enabled'], false)
    changed = true
  }
  if (!changed) return false
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, doc.toString(), { mode: fs.statSync(file).mode & 0o777 })
  fs.renameSync(tmp, file)
  return true
}

/** The platforms named in a bot's config.yaml that are not explicitly off (the start gate's candidates). */
export function configPlatforms(profileHome: string): string[] {
  try {
    const doc = parseDocument(fs.readFileSync(join(profileHome, 'config.yaml'), 'utf8'))
    const p = doc.toJS()?.platforms
    if (!p || typeof p !== 'object') return []
    return Object.entries(p as Record<string, unknown>)
      .filter(([name, v]) => PLATFORM.test(name) && !(v && typeof v === 'object' && (v as { enabled?: unknown }).enabled === false))
      .map(([name]) => name)
  } catch {
    return []
  }
}

/**
 * The start gate on disk: every platform of every bot that another machine owns is switched off in its config.yaml.
 * `homes`: profile name → profile home. Returns what it switched off.
 */
export function gateConfigs(homes: { profile: string; home: string }[], owners: GatewayOwner[], self: string): { profile: string; platform: string }[] {
  const m = ownerMap(owners)
  const out: { profile: string; platform: string }[] = []
  for (const h of homes) {
    const theirs = configPlatforms(h.home).filter((p) => {
      const o = m.get(key(h.profile, p))
      return !!o && o.owner !== self
    })
    if (theirs.length && disableInConfig(h.home, theirs)) out.push(...theirs.map((platform) => ({ profile: h.profile, platform })))
  }
  return out
}

// ---- the running reconcile ----

export interface ReconcileReport {
  /** Moved to this machine since the last pass (by the other machine's screens): switched on here. */
  arrived: { profile: string; platform: string }[]
  /** Switched off here: another machine owns them (or a newer epoch said so). */
  stopped: { profile: string; platform: string }[]
  /** Claimed for this machine: on here and owned by nobody yet. */
  claimed: { profile: string; platform: string }[]
  /** Handovers this machine let go of (the hub committed them to the other machine). */
  released: { profile: string; platform: string }[]
}

/**
 * One reconcile pass with the hub reachable: let go of handovers asked of this machine, claim what nobody owns, and
 * switch off what another machine owns. Never switches a platform on (only a handover does, once).
 */
export async function reconcileGateways(o: {
  self: string
  hub: GatewayHub
  local: LocalGateway
  owners: GatewayOwner[]
  /** The owners of the last pass: a row that moved to this machine since is switched on here, once. */
  previous?: GatewayOwner[]
}): Promise<ReconcileReport> {
  const report: ReconcileReport = { arrived: [], stopped: [], claimed: [], released: [] }
  const m = ownerMap(o.owners)
  const before = ownerMap(o.previous ?? [])
  for (const row of o.owners) {
    const was = before.get(key(row.profile, row.platform))
    if (row.owner !== o.self || !was || was.owner === o.self || was.epoch >= row.epoch) continue
    const files = await o.hub.pairing(row.profile, row.platform).catch(() => [])
    if (files.length) o.local.writePairing(row.profile, row.platform, files)
    await o.local.setEnabled(row.profile, row.platform, true)
    report.arrived.push({ profile: row.profile, platform: row.platform })
  }
  // Layer 2: a handover asked of this machine (the other one wants the platform): stop polling first, then release.
  for (const row of o.owners) {
    if (row.owner !== o.self || !row.pendingTo || row.pendingTo === o.self) continue
    await o.local.setEnabled(row.profile, row.platform, false)
    const done = await o.hub.release(row.profile, row.platform, row.epoch, o.local.readPairing(row.profile, row.platform))
    if (done) {
      m.set(key(row.profile, row.platform), done)
      report.released.push({ profile: row.profile, platform: row.platform })
    }
  }
  for (const p of await o.local.list()) {
    if (!p.enabled) continue
    const row = m.get(key(p.profile, p.platform))
    if (!row) {
      const got = await o.hub.claim(p.profile, p.platform)
      m.set(key(p.profile, p.platform), got)
      if (got.owner === o.self) {
        report.claimed.push({ profile: p.profile, platform: p.platform })
        continue
      }
    }
    const now = m.get(key(p.profile, p.platform))!
    if (now.owner !== o.self) {
      await o.local.setEnabled(p.profile, p.platform, false)
      report.stopped.push({ profile: p.profile, platform: p.platform })
    }
  }
  return report
}

/** With the hub unreachable: only switch off what the last known owners give to another machine. */
export async function enforceKnownOwners(o: { self: string; local: LocalGateway; owners: GatewayOwner[] }): Promise<{ profile: string; platform: string }[]> {
  const m = ownerMap(o.owners)
  const stopped: { profile: string; platform: string }[] = []
  for (const p of await o.local.list()) {
    const row = m.get(key(p.profile, p.platform))
    if (p.enabled && row && row.owner !== o.self) {
      await o.local.setEnabled(p.profile, p.platform, false)
      stopped.push({ profile: p.profile, platform: p.platform })
    }
  }
  return stopped
}

/**
 * Moves a platform to this machine or the other one through the hub. When the hub commits to this machine, the
 * pairing files are laid down and the platform is switched on here; when it commits away, it is switched off here.
 */
export async function moveGateway(o: { self: string; hub: GatewayHub; local: LocalGateway; row: GatewayOwner; to: string }): Promise<HandoverResult> {
  if (o.row.owner === o.to) return { state: 'committed', owner: o.row, pairing: [] }
  // Letting go of our own platform first: the hub commits only after the owner stopped polling (layer 2).
  if (o.row.owner === o.self) {
    await o.local.setEnabled(o.row.profile, o.row.platform, false)
    const asked = await o.hub.handover(o.row.profile, o.row.platform, o.to, o.row.epoch)
    if (asked.state === 'stale') return asked
    const owner = asked.state === 'committed' ? asked.owner : await o.hub.release(o.row.profile, o.row.platform, asked.owner.epoch, o.local.readPairing(o.row.profile, o.row.platform))
    return owner ? { state: 'committed', owner, pairing: [] } : { state: 'stale', owner: null }
  }
  const r = await o.hub.handover(o.row.profile, o.row.platform, o.to, o.row.epoch)
  if (r.state === 'committed' && r.owner.owner === o.self) {
    if (r.pairing.length) o.local.writePairing(o.row.profile, o.row.platform, r.pairing)
    await o.local.setEnabled(o.row.profile, o.row.platform, true)
  }
  return r
}

// ---- pairing files ----

const PAIRING_DIRS = ['platforms/pairing', 'pairing']

/** A platform's approved-users file from whichever pairing dir the bot uses (the engine moved it to platforms/pairing). */
export function readPairingFiles(profileHome: string, platform: string): PairingFile[] {
  if (!PLATFORM.test(platform)) return []
  const out: PairingFile[] = []
  for (const d of PAIRING_DIRS) {
    const rel = `${d}/${platform}-approved.json`
    try {
      const content = fs.readFileSync(join(profileHome, rel), 'utf8')
      if (content.length <= 256 * 1024) out.push({ rel, content })
    } catch {
      /* not in this dir */
    }
  }
  return out
}

/** Lays down pairing files from the other machine (only `<dir>/<platform>-approved.json` names are accepted). */
export function writePairingFiles(profileHome: string, platform: string, files: PairingFile[]): void {
  for (const f of files) {
    const ok = PAIRING_DIRS.some((d) => f.rel === `${d}/${platform}-approved.json`)
    if (!ok || typeof f.content !== 'string') continue
    const file = join(profileHome, f.rel)
    fs.mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 })
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, f.content, { mode: 0o600 })
    fs.renameSync(tmp, file)
  }
}
