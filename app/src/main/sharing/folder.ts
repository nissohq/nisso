import fs from 'node:fs'
import os from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { LocalizedError } from '../../shared/i18n/errors'
import { protectedEngineHomes } from '../engine/paths'

/** macOS's data volume: every folder of the user is also reachable under this path. */
const DATA_VOLUME = '/System/Volumes/Data'
/** The system's. Nothing in them may be shared, but what is in the user's own temp folder, which is in /private. */
const SYSTEM = ['/System', '/Library', '/private']
/** Everybody's: not to be shared whole. */
const COMMON = ['/', '/Volumes', '/Applications', '/Users', '/Users/Shared']

/** A directory as the disk knows it, so that links, letter case and the data volume's second door do not matter. */
const idOf = (p: string): string => {
  const s = fs.statSync(p, { bigint: true })
  return `${s.dev}:${s.ino}`
}

interface Place {
  /** Null: not on the disk now. */
  id: string | null
  /** The directories it lies in, up to the root, with itself. */
  chain: Set<string>
}

function realPath(p: string): string {
  const real = fs.realpathSync.native(p)
  if (!real.startsWith(`${DATA_VOLUME}/`)) return real
  const short = real.slice(DATA_VOLUME.length)
  try {
    return idOf(short) === idOf(real) ? short : real
  } catch {
    return real
  }
}

function placeOf(p: string): Place {
  let cur = resolve(p)
  let exists = true
  for (;;) {
    try {
      cur = realPath(cur)
      break
    } catch (e) {
      const { code } = e as NodeJS.ErrnoException
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw e
      exists = false
      cur = dirname(cur)
    }
  }
  const id = idOf(cur)
  const chain = new Set([id])
  for (; cur !== dirname(cur); cur = dirname(cur)) chain.add(idOf(dirname(cur)))
  return { id: exists ? id : null, chain }
}

const isIn = (inner: Place, outer: Place): boolean => outer.id !== null && inner.chain.has(outer.id)

/** The user's own temp folder; null when TMPDIR names one of everybody's. */
function ownTemp(): Place | null {
  const tmp = realPath(os.tmpdir())
  const isOwn = tmp.split('/').length > 3 && fs.statSync(tmp).uid === process.getuid?.()
  return isOwn ? placeOf(tmp) : null
}

/** A system folder, or a whole disk. */
function isSystem(real: string, folder: Place): boolean {
  if (COMMON.some((p) => placeOf(p).id === folder.id)) return true
  // Only where a disk is mounted is a folder on another device than the one it lies in.
  if (fs.statSync(real).dev !== fs.statSync(dirname(real)).dev) return true
  if (!SYSTEM.some((p) => isIn(folder, placeOf(p)))) return false
  const tmp = ownTemp()
  return !tmp || tmp.id === folder.id || !isIn(folder, tmp)
}

/** In a dot-folder of this home folder, where programs keep their keys, or where a link of such a name leads. */
function isInDotFolder(folder: Place, home: string): boolean {
  if (!fs.existsSync(home)) return false
  const homePlace = placeOf(home)
  return fs.readdirSync(home).some((name) => {
    if (!name.startsWith('.')) return false
    try {
      const dot = placeOf(join(home, name))
      return isIn(folder, dot) && !isIn(homePlace, dot)
    } catch {
      return false // a link in circles, or a place we cannot reach: not what `folder` is in
    }
  })
}

/** Most folders looked through for a repository inside: one with more is not lent, as it cannot be told. */
export const MAX_LOOKED = 20_000

const lower = (names: string[]): Set<string> => new Set(names.map((n) => n.toLowerCase()))
/** A git directory by its name: `.git`, or `<name>.git` as bare ones are called. */
const isGitName = (name: string): boolean => name.toLowerCase().endsWith('.git')
/** What a git directory has at its top. */
const isGitDir = (names: Set<string>): boolean => names.has('head') && names.has('objects') && names.has('refs')

function namesIn(dir: string): string[] {
  try {
    return fs.readdirSync(dir)
  } catch {
    return []
  }
}

/** Whether git would take this folder, or something it is in, for a repository. */
function inRepo(real: string): boolean {
  if (real.split('/').some(isGitName)) return true
  for (let dir = real; ; dir = dirname(dir)) {
    const names = lower(namesIn(dir))
    if (names.has('.git') || isGitDir(names)) return true
    if (dir === dirname(dir)) break
  }
  return lower(namesIn(real)).has('head')
}

/**
 * Refuses a folder with a repository anywhere below it (sharing.folderRepo), and one with more than `max` folders, as
 * that cannot be told (sharing.folderTooBig). Asynchronous, so that a large folder does not hold up the app; checkFolder
 * does the rest. A link is not followed: the jail follows none out of the folder either.
 */
export async function holdsRepo(path: string, max = MAX_LOOKED): Promise<void> {
  let real: string
  try {
    real = await fs.promises.realpath(path)
  } catch {
    throw new LocalizedError('sharing.folderMissing')
  }
  const left = [real]
  let looked = 0
  while (left.length) {
    const dir = left.pop()!
    if (++looked > max) throw new LocalizedError('sharing.folderTooBig')
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true })
    } catch {
      throw new LocalizedError('sharing.folderTooBig') // cannot be told
    }
    if (isGitDir(lower(entries.map((e) => e.name))) || entries.some((e) => isGitName(e.name))) throw new LocalizedError('sharing.folderRepo')
    for (const e of entries) if (e.isDirectory()) left.push(join(dir, e.name))
  }
}

/**
 * The real path of a folder the owner wants to share. Refuses one that would open the owner's secrets, the app or the
 * engine to the guest, one that another share uses, and one in a repository. What is below it holdsRepo
 * looks through. The engine's jail checks it again (nisso_jail/policy.py).
 */
export function checkFolder(path: string, o: { others: string[]; engineHome: string; userData: string }): string {
  let real: string
  let folder: Place
  try {
    if (!isAbsolute(path)) throw new Error('not absolute')
    real = realPath(path)
    if (!fs.statSync(real).isDirectory()) throw new Error('not a folder')
    folder = placeOf(real)
  } catch {
    throw new LocalizedError('sharing.folderMissing')
  }
  const touches = (p: string): boolean => {
    const other = placeOf(p)
    return isIn(folder, other) || isIn(other, folder)
  }
  // $HOME may point elsewhere than the account's own home.
  const homes = [...new Set([os.homedir(), os.userInfo().homedir])]
  const closed = [...homes.flatMap((h) => [join(h, '.ssh'), join(h, 'Library'), ...protectedEngineHomes(h)]), o.engineHome, o.userData]
  let isProtected: boolean
  let isTaken: boolean
  try {
    isProtected = [...homes, DATA_VOLUME].some((p) => isIn(placeOf(p), folder)) || closed.some(touches) || isSystem(real, folder) || homes.some((h) => isInDotFolder(folder, h))
    isTaken = o.others.some(touches)
  } catch {
    isProtected = true // it cannot be told
    isTaken = false
  }
  if (isProtected) throw new LocalizedError('sharing.folderProtected')
  if (isTaken) throw new LocalizedError('sharing.folderTaken')
  // Nothing of a repository: the owner's programs run there (git, editors, agents) and would obey
  // what a guest left. Only a folder of its own can be lent.
  if (inRepo(real)) throw new LocalizedError('sharing.folderRepo')
  return real
}
