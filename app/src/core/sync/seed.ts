import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isMap, parseDocument } from 'yaml'
import { APP_NAMES } from '../../shared/coexist'
import { PREDECESSOR_APP_MCP } from '../../shared/legacy-names'
import { ENV_SETTING } from '../../main/sharing/profile-files'
import { nissoDb, nissoProfileHome } from '../move/nisso'

/**
 * The one-time seed when a VPS is added (spec 2026-12-12 §13.1): the Mac's shared set per bot (§3.1), not its runs.
 * The Mac collects it into a dir (`collectSeed`), the dir goes to the VPS like a move's backup, and the VPS lays it
 * down (`applySeed`, `brain-cli sync seed <dir>`). Files a VPS already had and that differ are kept in a backup
 * dir, never deleted. Counts are compared afterwards (bots, skills, memories), as the move's verify does.
 */

export const SEED_MANIFEST = 'seed.json'
export const SEED_VERSION = 1
/** §12: big skill folders stay local in v1. */
export const MAX_FILE_BYTES = 5 * 1024 * 1024
export const MAX_BOT_BYTES = 100 * 1024 * 1024

/** The whole-file shared files of a bot (§3.1). config.yaml and .env are filtered; memory.db goes as a snapshot. */
export const SHARED_FILES: readonly string[] = ['config.yaml', 'SOUL.md', 'profile.yaml', '.env', 'memories/MEMORY.md', 'memories/USER.md']
/** Shared dirs, file by file. */
export const SHARED_DIRS: readonly string[] = ['skills', 'skins']
/** Never shared, wherever they are inside a shared dir. */
const LOCAL_NAMES = new Set(['.curator_state', '.DS_Store', '__pycache__'])
/**
 * A Python environment a skill made for itself: built for this machine's system, hundreds of megabytes, useless on the
 * other one, and it used up the bot's limit so that its real skills stayed behind. Each machine makes its own.
 */
export const isMachineEnv = (dir: string): boolean => fs.existsSync(join(dir, 'pyvenv.cfg'))
/** config.yaml keys that belong to this machine (§5.3): the app MCP entry (its url holds this machine's secret). */
export const APP_MCP_KEYS: readonly string[] = [APP_NAMES.appMcp, PREDECESSOR_APP_MCP]

const CDP = ['browser', 'cdp_url'] as const
/**
 * A browser at this machine's own address: the app's relay on the Mac (`ws://`), the tunnel's end on the VPS (`http://`,
 * `core/hands/profile.ts`). On the other machine nothing answers there, and a bot sent there has no browser at all. A
 * browser elsewhere (a service the owner pays for) is a setting like any other.
 */
const OWN_ADDRESS = /^(?:ws|http)s?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i

type Doc = ReturnType<typeof parseDocument>
const ownBrowser = (doc: Doc): string | null => {
  const v = doc.getIn(CDP)
  return typeof v === 'string' && OWN_ADDRESS.test(v) ? v : null
}

export function dropOwnBrowser(doc: Doc): void {
  if (!ownBrowser(doc)) return
  doc.deleteIn(CDP)
  const rest = doc.get('browser', true)
  if (isMap(rest) && rest.items.length === 0) doc.delete('browser')
}

/** The receiving machine's own browser stays. On the VPS a `ws://` one is the Mac's, from before this was held back. */
export function keepOwnBrowser(doc: Doc, mine: Doc, isVps: boolean): void {
  const v = ownBrowser(mine)
  if (v && !(isVps && v.startsWith('ws'))) doc.setIn(CDP, v)
}

export interface SeedFile {
  rel: string
  sha256: string
  size: number
}
export interface SeedBot {
  name: string
  files: SeedFile[]
  /** Files over the limits (§12): they stay on the Mac, and the owner is told. */
  skipped: string[]
  /** Live memories in the bot's Nisso memory snapshot; null without one. */
  memories: number | null
}
export interface SeedManifest {
  version: number
  createdAt: number
  bots: SeedBot[]
  /* An older Nisso also listed the Mac's messaging platforms here (`gateways`); it is read by nothing. */
}

export interface SeedCounts {
  bots: number
  skills: number
  memories: number
}

const sha256 = (b: Buffer): string => createHash('sha256').update(b).digest('hex')

/** The shared form of config.yaml: the file minus this machine's own keys (comments and order kept). */
export function sharedConfig(text: string): string {
  const doc = parseDocument(text)
  if (doc.errors.length || !isMap(doc.contents)) return text
  for (const name of APP_MCP_KEYS) if (doc.hasIn(['mcp_servers', name])) doc.deleteIn(['mcp_servers', name])
  dropOwnBrowser(doc)
  return doc.toString()
}

/** The shared form of a .env: keys only; variables that steer the engine stay local (§3.1). */
export function sharedEnv(text: string): string {
  return text
    .split('\n')
    .filter((l) => {
      const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(l)
      return m ? !ENV_SETTING.test(m[1]) : false
    })
    .map((l) => `${l}\n`)
    .join('')
}

/** `.env` on the receiving side: its own engine settings kept, every key from the seed, its other keys kept too. */
export function mergeEnv(local: string, seed: string): string {
  const name = (l: string): string | null => /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(l)?.[1] ?? null
  const fromSeed = new Map(seed.split('\n').filter((l) => name(l)).map((l) => [name(l)!, l]))
  const out: string[] = []
  const done = new Set<string>()
  for (const l of local.split('\n')) {
    const n = name(l)
    if (n && fromSeed.has(n) && !ENV_SETTING.test(n)) {
      out.push(fromSeed.get(n)!)
      done.add(n)
    } else if (l !== '' || out.length) out.push(l)
  }
  while (out.length && out[out.length - 1] === '') out.pop()
  for (const [n, l] of fromSeed) if (!done.has(n) && !ENV_SETTING.test(n)) out.push(l)
  return out.length ? `${out.join('\n')}\n` : ''
}

/** config.yaml on the receiving side: the seed's shared form plus this machine's own app MCP entry, if it had one. */
export function mergeConfig(local: string | null, seed: string): string {
  if (!local) return seed
  const mine = parseDocument(local)
  const doc = parseDocument(seed)
  if (mine.errors.length || doc.errors.length || !isMap(doc.contents)) return seed
  for (const name of APP_MCP_KEYS) {
    const entry = mine.getIn(['mcp_servers', name], true)
    if (entry !== undefined) doc.setIn(['mcp_servers', name], entry)
  }
  keepOwnBrowser(doc, mine, process.platform !== 'darwin')
  return doc.toString()
}

function walk(root: string, base = root, out: string[] = []): string[] {
  let entries: fs.Dirent[] = []
  try {
    entries = fs.readdirSync(base, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    if (LOCAL_NAMES.has(e.name)) continue
    const p = join(base, e.name)
    if (e.isDirectory()) {
      if (!isMachineEnv(p)) walk(root, p, out)
    } else if (e.isFile()) out.push(relative(root, p).split(sep).join('/'))
  }
  return out
}

/** The rel paths of a bot's shared set that exist on disk (sorted). */
export function sharedPaths(profileHome: string): string[] {
  const out = SHARED_FILES.filter((f) => {
    try {
      return fs.lstatSync(join(profileHome, f)).isFile()
    } catch {
      return false
    }
  })
  for (const d of SHARED_DIRS) out.push(...walk(join(profileHome, d)).map((r) => `${d}/${r}`))
  return out.sort()
}

const countSkills = (files: string[]): number => files.filter((f) => /^skills\/(.+\/)?SKILL\.md$/.test(f)).length

/** Live memories in a Nisso memory database file (read only). */
export function liveMemories(dbFile: string): number {
  const db = new DatabaseSync(dbFile, { readOnly: true })
  try {
    return Number((db.prepare('SELECT count(*) AS n FROM memories WHERE retracted_at IS NULL').get() as { n: number }).n)
  } finally {
    db.close()
  }
}

/** The Mac's side: every bot's shared set into `out` (empty or missing), with Nisso memory snapshots. */
export async function collectSeed(o: {
  home: string
  profiles: string[]
  out: string
  /** `nissoMoveTools(...).snapshot` (VACUUM INTO through the plugin's CLI). */
  snapshot: (profileHome: string, outFile: string) => Promise<void>
  /** The memory backend: snapshots only for Nisso memory. */
  nissoMemory: boolean
  now?: () => number
}): Promise<SeedManifest> {
  fs.mkdirSync(o.out, { recursive: true, mode: 0o700 })
  const bots: SeedBot[] = []
  for (const name of o.profiles) {
    const home = nissoProfileHome(o.home, name)
    const files: SeedFile[] = []
    const skipped: string[] = []
    let total = 0
    for (const rel of sharedPaths(home)) {
      let data = fs.readFileSync(join(home, rel))
      if (rel === 'config.yaml') data = Buffer.from(sharedConfig(data.toString('utf8')))
      if (rel === '.env') data = Buffer.from(sharedEnv(data.toString('utf8')))
      if (data.length > MAX_FILE_BYTES || total + data.length > MAX_BOT_BYTES) {
        skipped.push(rel)
        continue
      }
      total += data.length
      const dest = join(o.out, 'files', name, rel)
      fs.mkdirSync(dirname(dest), { recursive: true, mode: 0o700 })
      fs.writeFileSync(dest, data, { mode: 0o600 })
      files.push({ rel, sha256: sha256(data), size: data.length })
    }
    let memories: number | null = null
    if (o.nissoMemory && fs.existsSync(nissoDb(home))) {
      const snap = join(o.out, 'nisso-memory', `${name}.db`)
      fs.mkdirSync(dirname(snap), { recursive: true, mode: 0o700 })
      await o.snapshot(home, snap)
      memories = liveMemories(snap)
    }
    bots.push({ name, files, skipped, memories })
  }
  const m: SeedManifest = { version: SEED_VERSION, createdAt: (o.now ?? Date.now)(), bots }
  fs.writeFileSync(join(o.out, SEED_MANIFEST), JSON.stringify(m, null, 2), { mode: 0o600 })
  return m
}

export function seedCounts(m: SeedManifest): SeedCounts {
  return {
    bots: m.bots.length,
    skills: m.bots.reduce((n, b) => n + countSkills(b.files.map((f) => f.rel)), 0),
    memories: m.bots.reduce((n, b) => n + (b.memories ?? 0), 0)
  }
}

const BOT = /^[a-z0-9][a-z0-9_-]{0,63}$|^default$/
const safeRel = (rel: string): boolean => {
  if (!rel || isAbsolute(rel) || rel.includes('\\') || rel.includes('\0')) return false
  const parts = rel.split('/')
  if (parts.some((p) => p === '..' || p === '.' || p === '')) return false
  return SHARED_FILES.includes(rel) || SHARED_DIRS.includes(parts[0])
}

function writeAtomic(file: string, data: Buffer | string, mode = 0o600): void {
  fs.mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.seed-${process.pid}.tmp`
  fs.writeFileSync(tmp, data, { mode })
  fs.renameSync(tmp, file)
}

/**
 * The VPS's side. Checks the manifest and every file's sha256 before anything is written, creates the bots the VPS
 * lacks (`createProfile`, so the engine makes its dirs), lays the files down (config.yaml and .env merged with the VPS's
 * own keys), installs the memory snapshots, and drops the skills prompt snapshot so the engine rebuilds it. A file that
 * existed and differs is copied to `backupDir` first. Returns the counts on disk afterwards.
 */
export async function applySeed(o: {
  dir: string
  home: string
  backupDir: string
  createProfile: (name: string) => Promise<void>
}): Promise<SeedCounts> {
  const m = JSON.parse(fs.readFileSync(join(o.dir, SEED_MANIFEST), 'utf8')) as SeedManifest
  if (m.version !== SEED_VERSION || !Array.isArray(m.bots)) throw new Error('seed: unknown manifest')
  for (const b of m.bots) {
    if (!BOT.test(b.name)) throw new Error(`seed: bad bot name ${b.name}`)
    for (const f of b.files) {
      if (!safeRel(f.rel)) throw new Error(`seed: unsafe path ${f.rel}`)
      const src = join(o.dir, 'files', b.name, f.rel)
      const st = fs.lstatSync(src)
      if (!st.isFile() || sha256(fs.readFileSync(src)) !== f.sha256) throw new Error(`seed: ${b.name}/${f.rel} does not match`)
    }
  }
  const keep = (file: string, rel: string): void => {
    const to = join(o.backupDir, rel)
    fs.mkdirSync(dirname(to), { recursive: true, mode: 0o700 })
    fs.copyFileSync(file, to)
  }
  let skills = 0
  let memories = 0
  for (const b of m.bots) {
    const home = nissoProfileHome(o.home, b.name)
    const wanted = new Set([...b.files.map((f) => f.rel), ...b.skipped])
    if (b.name !== 'default' && !fs.existsSync(home)) {
      await o.createProfile(b.name)
      // The engine gives a new bot its bundled skills; one the owner had removed must not come back through the sync.
      for (const rel of sharedPaths(home)) if (rel.startsWith('skills/') && !wanted.has(rel)) fs.rmSync(join(home, rel), { force: true })
    }
    fs.mkdirSync(home, { recursive: true, mode: 0o700 })
    for (const f of b.files) {
      const target = join(home, f.rel)
      let data: Buffer | string = fs.readFileSync(join(o.dir, 'files', b.name, f.rel))
      const old = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : null
      if (f.rel === 'config.yaml') data = mergeConfig(old, data.toString('utf8'))
      if (f.rel === '.env') data = mergeEnv(old ?? '', data.toString('utf8'))
      if (old !== null && old !== data.toString()) keep(target, join(b.name, f.rel))
      writeAtomic(target, data, f.rel === '.env' ? 0o600 : 0o644)
    }
    skills += countSkills(sharedPaths(home).filter((rel) => wanted.has(rel) && !b.skipped.includes(rel)))
    const snap = join(o.dir, 'nisso-memory', `${b.name}.db`)
    if (fs.existsSync(snap)) {
      const db = nissoDb(home)
      if (fs.existsSync(db)) keep(db, join(b.name, 'nisso_memory', 'memory.db'))
      for (const x of ['-wal', '-shm']) fs.rmSync(`${db}${x}`, { force: true })
      fs.mkdirSync(dirname(db), { recursive: true, mode: 0o700 })
      fs.copyFileSync(snap, `${db}.seed.tmp`)
      fs.renameSync(`${db}.seed.tmp`, db)
      memories += liveMemories(db)
    }
  }
  // The engine caches the skills index; a changed skills dir must be read again (agent/prompt_builder.py at v0.23.6).
  fs.rmSync(join(o.home, '.skills_prompt_snapshot.json'), { force: true })
  return { bots: m.bots.length, skills, memories }
}

/** The manifest of a seed dir. */
export function readSeedManifest(dir: string): SeedManifest {
  return JSON.parse(fs.readFileSync(join(dir, SEED_MANIFEST), 'utf8')) as SeedManifest
}
