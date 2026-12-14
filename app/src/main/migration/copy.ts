// The copy-only switchover (29): on the first start of a renamed app, the old userData is copied (APFS clone where
// possible) into the new one. Never a move or a delete: the old folder stays bit-identical, so the old app can still
// be started as a fallback. An interrupted run leaves the in-progress marker (`.migrating`) and is redone on the next
// start. Symlinks are copied verbatim: relative ones stay inside the new folder, absolute ones (and venv shebangs under
// engine/runtime) still point into the old folder, so the old folder must stay until those are rebuilt (spec §5.7).
import fs from 'node:fs'
import path from 'node:path'

/** Top-level entries never copied: the old instance's lock files and Chromium caches. */
export const EXCLUDE_TOP: RegExp[] = [/^Singleton/, /^Cache$/, /^Code Cache$/, /^GPUCache$/, /^Dawn/]
/** Removed from the copy: safeStorage blobs that the new app's Keychain item cannot open. */
export const DROP_AFTER_COPY: string[] = ['tokens.bin', 'engine/serve-token.bin']

export const MARKER = 'migrated-from.json'
/** Written into the new dir before anything is copied and removed only after prefs.json and the marker are in place:
 * while it exists the migration is not done, whatever else the new dir holds, and the next start redoes it. */
export const IN_PROGRESS = '.migrating'

/** File operations a test can make fail half-way. */
export interface MigrationFsOps {
  rename: (from: string, to: string) => void
}

export interface MigrationMarker {
  from: string
  at: number
  files: { path: string; bytes: number }[]
}

const exists = (p: string): boolean => fs.existsSync(p)
/** The real path (symlinks resolved); for a dir that does not exist yet, its parent's real path plus its name. */
function real(p: string): string {
  const abs = path.resolve(p)
  try {
    return fs.realpathSync.native(abs)
  } catch {
    return abs === path.dirname(abs) ? abs : path.join(real(path.dirname(abs)), path.basename(abs))
  }
}
const same = (a: string, b: string): boolean => real(a) === real(b)

export function needsMigration(o: { oldDir: string; newDir: string; renamed: boolean }): boolean {
  if (!o.renamed || same(o.oldDir, o.newDir)) return false
  if (!exists(path.join(o.oldDir, 'prefs.json'))) return false
  if (exists(path.join(o.newDir, IN_PROGRESS))) return true
  return !exists(path.join(o.newDir, MARKER)) && !exists(path.join(o.newDir, 'prefs.json'))
}

export function readMarker(newDir: string): MigrationMarker | null {
  if (exists(path.join(newDir, IN_PROGRESS))) return null
  try {
    const m = JSON.parse(fs.readFileSync(path.join(newDir, MARKER), 'utf8')) as Partial<MigrationMarker>
    if (typeof m?.from !== 'string' || typeof m.at !== 'number' || !Array.isArray(m.files)) return null
    const files = m.files.filter((f): f is { path: string; bytes: number } => !!f && typeof f.path === 'string' && typeof f.bytes === 'number')
    return { from: m.from, at: m.at, files }
  } catch {
    return null
  }
}

/** Leftover `<newDir>.migrating-*` siblings of an earlier, interrupted run. */
function removeLeftovers(newDir: string): void {
  const parent = path.dirname(newDir)
  const prefix = `${path.basename(newDir)}.migrating-`
  let names: string[] = []
  try {
    names = fs.readdirSync(parent)
  } catch {
    return
  }
  for (const n of names) if (n.startsWith(prefix)) fs.rmSync(path.join(parent, n), { recursive: true, force: true })
}

function listFiles(root: string): { path: string; bytes: number }[] {
  const out: { path: string; bytes: number }[] = []
  const walk = (dir: string, rel: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name
      const p = path.join(dir, e.name)
      if (e.isDirectory()) walk(p, r)
      else if (e.isFile()) out.push({ path: r, bytes: fs.statSync(p).size })
    }
  }
  walk(root, '')
  return out.sort((a, b) => a.path.localeCompare(b.path))
}

/** The copied prefs' text: `loginItemConfigured: false`, so the new app registers its own login item. Else unchanged
 * (a file that is not a JSON object is copied as it is). */
function prefsWithoutLoginItem(prefsFile: string): string {
  const text = fs.readFileSync(prefsFile, 'utf8')
  try {
    const raw = JSON.parse(text) as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return text
    return JSON.stringify({ ...(raw as Record<string, unknown>), loginItemConfigured: false })
  } catch {
    return text
  }
}

/** tmp file in the same dir + rename: the target is either absent or complete. */
function writeAtomic(file: string, text: string, ops: MigrationFsOps): void {
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, text)
  ops.rename(tmp, file)
}

export function migrateUserData(o: { oldDir: string; newDir: string; now?: () => number; fsOps?: Partial<MigrationFsOps> }): MigrationMarker {
  const oldDir = path.resolve(o.oldDir)
  const newDir = path.resolve(o.newDir)
  if (same(oldDir, newDir)) throw new Error('migration: old and new userData are the same folder')
  const ops: MigrationFsOps = { rename: (a, b) => fs.renameSync(a, b), ...o.fsOps }
  removeLeftovers(newDir)
  // 0. Not done until this is gone (an interrupted run anywhere below is redone from the intact old dir).
  fs.mkdirSync(newDir, { recursive: true })
  fs.writeFileSync(path.join(newDir, IN_PROGRESS), '')
  const tmp = `${newDir}.migrating-${process.pid}`
  console.info(`userData migration: copying ${oldDir} -> ${newDir}`)
  try {
    // 1. Copy into a sibling temp dir (clone on APFS), skipping locks and caches at the top level.
    fs.cpSync(oldDir, tmp, {
      recursive: true,
      mode: fs.constants.COPYFILE_FICLONE,
      verbatimSymlinks: true,
      filter: (src) => {
        const rel = path.relative(oldDir, src)
        if (!rel || rel.includes(path.sep)) return true
        return !EXCLUDE_TOP.some((re) => re.test(rel))
      }
    })
    // 2. Secrets the new Keychain item cannot open.
    for (const rel of DROP_AFTER_COPY) fs.rmSync(path.join(tmp, rel), { force: true })
    const files = listFiles(tmp)
    // 3. Into newDir (Electron may already have made it and put a few Chromium files there; the old data wins),
    //    everything but prefs.json.
    for (const name of fs.readdirSync(tmp)) {
      if (name === 'prefs.json') continue
      const dest = path.join(newDir, name)
      fs.rmSync(dest, { recursive: true, force: true })
      ops.rename(path.join(tmp, name), dest)
    }
    // 4. prefs.json last and atomically, with loginItemConfigured reset (the new app registers its own login item).
    const prefs = path.join(tmp, 'prefs.json')
    if (exists(prefs)) writeAtomic(path.join(newDir, 'prefs.json'), prefsWithoutLoginItem(prefs), ops)
    // 5. The done marker, then the in-progress marker goes.
    const marker: MigrationMarker = { from: oldDir, at: (o.now ?? Date.now)(), files }
    writeAtomic(path.join(newDir, MARKER), JSON.stringify(marker), ops)
    fs.rmSync(path.join(newDir, IN_PROGRESS), { force: true })
    return marker
  } finally {
    // 6. (On a crash the temp dir stays; the next run removes it first.)
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}
