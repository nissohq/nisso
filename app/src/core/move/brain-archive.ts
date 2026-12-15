import fs from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { LocalizedError } from '../../shared/i18n/errors'
import type { Exec } from '../exec'

/**
 * The app's own state that moves with the home. Machine-local or safeStorage-sealed files stay: `homebase/` (each
 * machine keeps its id and state), `tokens.bin`, `engine/` (incl. serve-token.bin; the engine home moves through
 * `hermes backup`), `presence.json` and Chromium caches.
 */
export const BRAIN_FILES: readonly string[] = [
  'prefs.json',
  'state.json',
  'discussions.json',
  'asks.json',
  'published-apps.json',
  'published-apps/',
  'mobile-devices.json',
  'mobile-vapid.json',
  'mcp.json',
  'browser-relay.json',
  'doc-history/',
  'nisso-projects.json'
]

const TOP = new Set(BRAIN_FILES.map((f) => f.replace(/\/$/, '')))
/** Files of removed features (goals, coding). An older app still packs them: they are checked like the rest, then left out. */
const RETIRED = new Set(['goals.json', 'projects.json'])

async function run(tar: Exec, args: string[]): Promise<string> {
  const r = await tar('tar', args)
  if (r.code !== 0) throw new Error(`tar ${args[0]} failed (${r.code}): ${r.stderr.trim()}`)
  return r.stdout
}

/** Packs the BRAIN_FILES that exist under `userData` into `outFile` (an explicit file list, nothing else). */
export async function packBrain(userData: string, outFile: string, tar: Exec): Promise<void> {
  const present = BRAIN_FILES.map((f) => f.replace(/\/$/, '')).filter((f) => fs.existsSync(join(userData, f)))
  // An empty list: an archive with no members (both bsdtar and GNU tar read a file list from -T).
  await run(tar, present.length ? ['-cf', outFile, '-C', userData, '--', ...present] : ['-cf', outFile, '-T', '/dev/null'])
}

/** The member names of an archive. */
export async function listArchive(file: string, tar: Exec): Promise<string[]> {
  return (await run(tar, ['-tf', file])).split('\n').filter((l) => l !== '')
}

/** A member name that is relative, has no `..` segment and starts with one of BRAIN_FILES. */
function allowed(name: string): boolean {
  const n = name.replace(/^\.\//, '')
  if (!n || isAbsolute(n) || n.includes('\\')) return false
  const parts = n.split('/')
  if (parts.includes('..')) return false
  return TOP.has(parts[0]) || RETIRED.has(parts[0])
}

const unsafe = (name: string) => new LocalizedError('homebase.archiveUnsafe', { name })

/**
 * I3, first half: checks every member name (`tar -tf`), extracts into an empty staging dir, then walks what came out
 * with lstat. Only regular files (one link each) and dirs under BRAIN_FILES pass: a symlink, a hardlink or anything
 * else fails the whole restore before a single file of the live userData is touched.
 */
export async function stageBrain(file: string, staging: string, tar: Exec): Promise<void> {
  const bad = (await listArchive(file, tar)).filter((n) => !allowed(n))
  if (bad.length) throw unsafe(bad[0])
  fs.mkdirSync(staging, { recursive: true, mode: 0o700 })
  if (fs.readdirSync(staging).length) throw new LocalizedError('homebase.targetNotEmpty')
  try {
    await extractChecked(file, staging, tar)
  } catch (e) {
    // rmSync unlinks a symlink itself, never what it points at.
    fs.rmSync(staging, { recursive: true, force: true })
    throw e
  }
}

async function extractChecked(file: string, staging: string, tar: Exec): Promise<void> {
  await run(tar, ['-xf', file, '-C', staging])
  const walk = (dir: string, rel: string) => {
    for (const name of fs.readdirSync(dir)) {
      const r = rel ? `${rel}/${name}` : name
      if (!rel && !TOP.has(name) && !RETIRED.has(name)) throw unsafe(r)
      const st = fs.lstatSync(join(dir, name))
      if (st.isDirectory()) walk(join(dir, name), r)
      else if (!st.isFile() || st.nlink !== 1) throw unsafe(r)
    }
  }
  walk(staging, '')
  for (const name of RETIRED) fs.rmSync(join(staging, name), { recursive: true, force: true })
}

const SWAP_FILE = '.swapped.json'

/**
 * I3, second half: each staged top-level entry replaces the live one by rename (same filesystem); the live one goes
 * to `backupDir` first. `undoBrain` puts it back. Returns the swapped names.
 */
export function swapBrain(staging: string, userData: string, backupDir: string): string[] {
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 })
  const names = fs.readdirSync(staging).filter((n) => TOP.has(n))
  const hadBefore: string[] = []
  // The record first: a crash halfway still knows what to undo.
  const record = () => fs.writeFileSync(join(backupDir, SWAP_FILE), JSON.stringify({ names, hadBefore }))
  record()
  for (const n of names) {
    const live = join(userData, n)
    if (fs.existsSync(live) || isLink(live)) {
      fs.renameSync(live, join(backupDir, n))
      hadBefore.push(n)
      record()
    }
    fs.renameSync(join(staging, n), live)
  }
  return names
}

function isLink(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink()
  } catch {
    return false
  }
}

/** Puts the target's own brain files back (a rollback): the restored ones go to `asideDir`, never deleted. */
export function undoBrain(userData: string, backupDir: string, asideDir: string): void {
  let rec: { names?: unknown; hadBefore?: unknown }
  try {
    rec = JSON.parse(fs.readFileSync(join(backupDir, SWAP_FILE), 'utf8'))
  } catch {
    return
  }
  const names = Array.isArray(rec.names) ? rec.names.filter((n): n is string => typeof n === 'string' && TOP.has(n)) : []
  const had = new Set(Array.isArray(rec.hadBefore) ? rec.hadBefore : [])
  fs.mkdirSync(asideDir, { recursive: true, mode: 0o700 })
  for (const n of names) {
    const live = join(userData, n)
    if (fs.existsSync(live) || isLink(live)) fs.renameSync(live, join(asideDir, n))
    if (had.has(n) && fs.existsSync(join(backupDir, n))) fs.renameSync(join(backupDir, n), live)
  }
  fs.rmSync(join(backupDir, SWAP_FILE), { force: true })
}
