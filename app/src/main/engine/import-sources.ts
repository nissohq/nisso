import fs from 'node:fs'
import os from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { ImportKind, ImportSource } from '../../shared/importer'
import { currentEngine } from './current'
import { inside, realEngineHome, realResolve } from './paths'

/** OpenClaw was called Clawdbot and Moltbot before. */
const OPENCLAW_HOMES = ['.openclaw', '.clawdbot', '.moltbot']
const OPENCLAW_SETTINGS = ['openclaw.json', 'clawdbot.json', 'moltbot.json']

const isFile = (p: string): boolean => fs.statSync(p, { throwIfNoEntry: false })?.isFile() === true

const entries = (p: string): string[] => {
  try {
    return fs.readdirSync(p).map((n) => join(p, n))
  } catch {
    return []
  }
}

/** Its settings file, or (they can be missing) an agent with its conversations. */
function isOpenClaw(dir: string): boolean {
  if (OPENCLAW_SETTINGS.some((f) => isFile(join(dir, f)))) return true
  return entries(join(dir, 'agents')).some((a) => isFile(join(a, 'agent', 'openclaw-agent.sqlite')) || entries(join(a, 'sessions')).some((f) => f.endsWith('.jsonl')))
}

const isEngineHome = (dir: string): boolean => ['state.db', 'config.yaml'].some((f) => isFile(join(dir, f)))

/** True for the app's own engine root and all that is in it: its home, the packs, backups and snapshots. */
function isOwnEngine(dir: string): boolean {
  const engine = currentEngine()
  return engine.mode === 'builtin' && inside(realResolve(dir), realResolve(dirname(engine.home())))
}

/** The install in `dir`, or null when it holds none or is the app's own engine (also through a link). */
export function identifySource(dir: string): ImportSource | null {
  try {
    const path = resolve(dir)
    const kind: ImportKind | null = isOpenClaw(path) ? 'openclaw' : isEngineHome(path) ? 'hermes' : null
    return kind && !isOwnEngine(path) ? { kind, path } : null
  } catch {
    // A folder that may not be read.
    return null
  }
}

const bytesOf = (file: string): number => fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0

/** How much an agent's conversations take up there. `agent` must be an id from a scan. */
export function conversationBytes(s: ImportSource, agent: string): number {
  const withWal = (db: string): number => bytesOf(db) + bytesOf(`${db}-wal`)
  if (s.kind === 'hermes') return withWal(join(agent === 'default' ? s.path : join(s.path, 'profiles', agent), 'state.db'))
  const home = join(s.path, 'agents', agent)
  return entries(join(home, 'sessions')).reduce((n, f) => n + bytesOf(f), withWal(join(home, 'agent', 'openclaw-agent.sqlite')))
}

/** Where OpenClaw keeps its data, as it looks for it itself (2026.11.6, src/config/state-dir.ts and
 * infra/home-dir.ts): OPENCLAW_STATE_DIR is that folder, OPENCLAW_HOME stands in for the user's home; `~` is allowed in
 * both. A relative one hangs on the folder OpenClaw was started in, which is not known here. */
function openClawHomes(home: string, env: NodeJS.ProcessEnv): string[] {
  const folder = (value: string | undefined, base: string): string | null => {
    const p = (value ?? '').trim().replace(/^~(?=$|\/)/, () => base)
    return isAbsolute(p) ? p : null
  }
  const ownHome = folder(env.OPENCLAW_HOME, home)
  const state = folder(env.OPENCLAW_STATE_DIR, ownHome ?? home)
  const homes = [...new Set([ownHome ?? home, home])].flatMap((h) => OPENCLAW_HOMES.map((n) => join(h, n)))
  return state ? [state, ...homes] : homes
}

/** The assistants on this Mac that can be brought over, at most one of each kind. What the environment names comes
 * first; the usual place is looked at too when that holds none. */
export function findImportSources(home: string = os.homedir(), env: NodeJS.ProcessEnv = process.env): ImportSource[] {
  const places: [ImportKind, string[]][] = [
    ['hermes', [realEngineHome(home, env), realEngineHome(home, {})]],
    ['openclaw', openClawHomes(home, env)]
  ]
  return places.flatMap(([kind, dirs]) => {
    const found = dirs.map(identifySource).find((s) => s?.kind === kind)
    return found ? [found] : []
  })
}
