import fs from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { StateFile } from '../../main/state-file'
import { homeMode, type HomeState, type Peer, type PeerAddress, type Role } from '../../shared/homebase'

/** Files under `<userData>/homebase/` (on the VPS `<data>/homebase/`). */
export const HOME_FILE = 'home.json'
export const PENDING_FILE = 'home.pending.json'
/** A copy of the last home.json that parsed: the way out of a corrupt home.json (I7). */
export const LAST_GOOD_FILE = 'home.last-good.json'

const AddressSchema = z.object({
  kind: z.enum(['ip', 'domain', 'nisso-name', 'tailnet']),
  host: z.string().min(1).max(253),
  port: z.number().int().min(1).max(65535),
  pin: z.string().regex(/^[A-Za-z0-9+/]{43}=$/).optional()
})

const PeerSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(['mac', 'vps']),
  name: z.string(),
  // Schema 2 peers have no transport (read as 'tailnet') and always a tailnet name.
  transport: z.enum(['tailnet', 'https']).optional(),
  tailnetName: z.string().optional(),
  url: z.string(),
  address: AddressSchema.nullable().optional()
})

const HomeStateSchema = z.object({
  schema: z.union([z.literal(2), z.literal(3)]).optional(),
  mode: z.enum(['shared', 'move']).optional(),
  homeId: z.string().min(1),
  generation: z.number().int().nonnegative(),
  home: z.string().min(1),
  since: z.number(),
  peers: z.array(PeerSchema),
  separate: z.object({ memory: z.enum(['nisso', 'hindsight', 'none']) }).optional()
})

export interface HomeStateDetail {
  state: HomeState | null
  /** The file exists but does not parse: a machine that once had a home.json must not silently become home. */
  corrupt: boolean
}

/**
 * Spec https pairing §8.2, §8.7: schema 2 → 3. A peer without a transport is a tailnet peer reached at its tailnet name
 * on 443 (`peerTransport`, `peerAddress`); the file itself is not rewritten for that, nothing else changes.
 */
export function peerAddress(p: Peer): PeerAddress | null {
  if (p.address !== undefined) return p.address
  return p.tailnetName ? { kind: 'tailnet', host: p.tailnetName, port: 443 } : null
}

/** On disk: schema 3 only once a peer is on https (a 0.3.0 VPS's brain still reads a tailnet-only home). */
function onDisk(s: HomeState): HomeState {
  const https = s.peers.some((p) => p.transport === 'https')
  if (https) return { ...s, schema: 3 }
  return s.schema === 3 ? { ...s, schema: 2 } : s
}

function readFile(path: string): HomeStateDetail {
  if (!fs.existsSync(path)) return { state: null, corrupt: false }
  try {
    const parsed = HomeStateSchema.safeParse(JSON.parse(fs.readFileSync(path, 'utf8')))
    return parsed.success ? { state: parsed.data as HomeState, corrupt: false } : { state: null, corrupt: true }
  } catch {
    return { state: null, corrupt: true }
  }
}

function writeFile(path: string, s: HomeState): void {
  new StateFile(path).write(HomeStateSchema.parse(onDisk(s)))
}

/** The state as the VPS gets it (`move state`): the same on-disk form. */
export const wireState = (s: HomeState): HomeState => HomeStateSchema.parse(onDisk(s)) as HomeState

/** The committed state with its corrupt flag. A missing file is `{ state: null, corrupt: false }` (today's behaviour). */
export function readHomeStateDetailed(dir: string): HomeStateDetail {
  return readFile(join(dir, HOME_FILE))
}

/** The committed state; null when missing or corrupt (see `readHomeStateDetailed` to tell the two apart). */
export function readHomeState(dir: string): HomeState | null {
  return readHomeStateDetailed(dir).state
}

const listeners = new Set<() => void>()
/** Tells each time this process puts a state in force: which machine is the home may be another one now. */
export function onHomeState(cb: () => void): () => void {
  listeners.add(cb)
  return () => listeners.delete(cb)
}

/** Writes `home.json` atomically (temp file + rename), and the same state as the last-good copy. */
export function writeHomeState(dir: string, s: HomeState): void {
  writeFile(join(dir, HOME_FILE), s)
  for (const cb of listeners) {
    try {
      cb()
    } catch (e) {
      console.error('homebase: a listener failed:', e instanceof Error ? e.message : e)
    }
  }
  writeFile(join(dir, LAST_GOOD_FILE), s)
}

/** The last state that was written whole (null when there is none or it does not parse either). */
export function readLastGood(dir: string): HomeState | null {
  return readFile(join(dir, LAST_GOOD_FILE)).state
}

/**
 * A corrupt home.json's way out (I7): the file is kept as `home.corrupt-<stamp>.json`, then this machine becomes the
 * home with one generation more than the last good state (peers kept), or with a fresh state when there is none.
 */
export function resetCorruptToSelf(dir: string, selfId: string, now: number, fresh: () => HomeState): HomeState {
  const file = join(dir, HOME_FILE)
  if (fs.existsSync(file)) fs.renameSync(file, join(dir, `home.corrupt-${now}.json`))
  discardPending(dir)
  const last = readLastGood(dir)
  const next: HomeState = last ? { ...last, generation: last.generation + 1, home: selfId, since: now } : fresh()
  writeHomeState(dir, next)
  return next
}

/** The switch's first half: the next state, not yet in force. */
export function writePending(dir: string, s: HomeState): void {
  writeFile(join(dir, PENDING_FILE), s)
}

/** The pending state; null when missing or unreadable. */
export function readPending(dir: string): HomeState | null {
  return readFile(join(dir, PENDING_FILE)).state
}

/** Puts the pending state in force (atomic write of home.json, then the pending file goes). Throws without one. */
export function commitPending(dir: string): HomeState {
  const pending = readPending(dir)
  if (!pending) throw new Error('homebase: no pending state to commit')
  writeHomeState(dir, pending)
  discardPending(dir)
  return pending
}

/** Drops the pending file; a missing one is fine. */
export function discardPending(dir: string): void {
  fs.rmSync(join(dir, PENDING_FILE), { force: true })
}

/** Drops a pending file that is not newer than the known committed generation (an interrupted switch); true if dropped. */
export function discardStalePending(dir: string, knownGeneration: number): boolean {
  const path = join(dir, PENDING_FILE)
  if (!fs.existsSync(path)) return false
  const pending = readPending(dir)
  if (pending && pending.generation > knownGeneration) return false
  discardPending(dir)
  return true
}

/** This machine's role from its own state. No state (a Mac-only user) means home. */
export function roleOf(s: HomeState | null, selfId: string): Role {
  if (!s) return 'home'
  // Shared mode (spec 2026-12-12 §11): every machine of the pair runs; nobody is anybody's guest.
  if (homeMode(s) === 'shared') return 'home'
  return s.home === selfId ? 'home' : 'guest'
}

/**
 * The role when both sides' states are known: the higher generation wins; an equal generation naming two different
 * homes is a conflict (both stop, the user picks the real one).
 */
export function resolve(local: HomeState, remote: HomeState | null, selfId: string): Role {
  if (!remote) return roleOf(local, selfId)
  // Both in shared mode: there is no home to disagree about.
  if (homeMode(local) === 'shared' && homeMode(remote) === 'shared') return 'home'
  if (local.generation === remote.generation) return local.home === remote.home ? roleOf(local, selfId) : 'conflict'
  return roleOf(local.generation > remote.generation ? local : remote, selfId)
}

/**
 * The VPS units' ExecCondition (C2): home only with a committed home.json naming this machine and no newer pending
 * switch. No home.json (a fresh VPS) is never home here.
 */
export function isHomeHere(dir: string, selfId: string | null): boolean {
  const d = readHomeStateDetailed(dir)
  if (!d.state || !selfId) return false
  // Shared mode: the VPS runs its engine, gateway and brain at boot like the Mac (spec 2026-12-12 §11).
  if (homeMode(d.state) === 'shared') return true
  const p = readPending(dir)
  if (p && p.generation > d.state.generation) return false
  return d.state.home === selfId
}
