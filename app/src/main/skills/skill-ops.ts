import { cpSync, existsSync, mkdirSync, readdirSync, realpathSync, renameSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { LocalizedError, encodeError } from '../../shared/i18n/errors'

export interface SkillOpsOpts {
  /** The engine home (`~/.hermes`): the default profile's `skills/` is here, the others under `profiles/<name>/`. */
  root: string
  /** unix seconds */
  now?: () => number
  /** Opens a file with the system's default app; resolves to an error text, '' on success (Electron `shell.openPath`). */
  open: (path: string) => Promise<string>
}

const PROFILE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const NOT_FOUND = encodeError('skills.notFound')

/** A skill name addresses one folder: no separators, no `..`, no hidden names (`.archive`), no NUL. */
function checkName(name: unknown): string {
  const n = typeof name === 'string' ? name : ''
  if (!n.trim() || n !== n.trim() || /[/\\\0]/.test(n) || n.startsWith('.')) throw new LocalizedError('skills.invalidName')
  return n
}

function checkProfile(profile: unknown): string {
  const p = typeof profile === 'string' ? profile : ''
  if (!PROFILE.test(p) || p.includes('..')) throw new LocalizedError('common.invalidProfile')
  return p
}

const isDir = (p: string): boolean => {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

/** Skill folders of a profile: archive, copy and open for the "new skill" card and the inbox detail. */
export function createSkillOps(opts: SkillOpsOpts) {
  const now = opts.now ?? (() => Math.floor(Date.now() / 1000))
  const profileDir = (p: string): string => (p === 'default' ? opts.root : join(opts.root, 'profiles', p))
  const skillsRoot = (p: string): string => join(profileDir(p), 'skills')

  /** `real` is inside `base` (both resolved through symlinks). */
  function inside(base: string, real: string): boolean {
    const rel = relative(base, real)
    return rel !== '' && !rel.startsWith('..') && !rel.split(sep).includes('..') && !rel.startsWith(sep)
  }

  /** The skill's folder: `skills/<name>` or `skills/<category>/<name>`, with a SKILL.md, never leaving the skills dir. */
  function find(profile: string, name: string): { dir: string; rel: string } {
    const base = skillsRoot(profile)
    if (!isDir(base)) throw new Error(NOT_FOUND)
    const realBase = realpathSync(base)
    const candidates = [name]
    for (const e of readdirSync(base, { withFileTypes: true })) {
      if (e.isDirectory() && !e.name.startsWith('.')) candidates.push(join(e.name, name))
    }
    for (const rel of candidates) {
      const d = join(base, rel)
      if (!existsSync(join(d, 'SKILL.md'))) continue
      const real = realpathSync(d)
      if (!inside(realBase, real) || real !== join(realBase, rel)) throw new LocalizedError('skills.outsideDir')
      return { dir: d, rel }
    }
    throw new Error(NOT_FOUND)
  }

  /** `skills/.archive/<name>-<unix>`: the soft delete (the engine's own archive location). */
  async function archive(profile: string, name: string): Promise<void> {
    const p = checkProfile(profile)
    const n = checkName(name)
    moveToArchive(p, n, find(p, n).dir)
  }

  function moveToArchive(p: string, n: string, dir: string): void {
    const arch = join(skillsRoot(p), '.archive')
    mkdirSync(arch, { recursive: true })
    renameSync(dir, join(arch, `${n}-${now()}`))
  }

  async function copy(fromProfile: string, name: string, toProfiles: string[], overwrite: boolean): Promise<{ copied: string[]; exists: string[] }> {
    const from = checkProfile(fromProfile)
    const n = checkName(name)
    if (!Array.isArray(toProfiles)) throw new LocalizedError('common.invalidProfile')
    const targets = toProfiles.map(checkProfile)
    const src = find(from, n)
    for (const t of targets) if (!isDir(profileDir(t))) throw new LocalizedError('skills.unknownProfile', { name: t })
    const out: { copied: string[]; exists: string[] } = { copied: [], exists: [] }
    for (const t of [...new Set(targets)]) {
      if (t === from) continue
      let existing: { dir: string; rel: string } | null = null
      try {
        existing = find(t, n)
      } catch (e) {
        if (!(e instanceof Error) || e.message !== NOT_FOUND) {
          // e.g. a symlinked (shared) skill: reported like an existing one, never a mid-loop abort
          out.exists.push(t)
          continue
        }
      }
      if (existing && !overwrite) {
        out.exists.push(t)
        continue
      }
      const dest = existing ? existing.dir : join(skillsRoot(t), src.rel)
      // the old one is archived (the same scheme as the undo), never deleted
      if (existing) moveToArchive(t, n, existing.dir)
      mkdirSync(join(dest, '..'), { recursive: true })
      cpSync(src.dir, dest, { recursive: true, verbatimSymlinks: true })
      out.copied.push(t)
    }
    return out
  }

  /** Opens the skill's SKILL.md in the system's editor. */
  async function skillOpen(profile: string, name: string): Promise<void> {
    const p = checkProfile(profile)
    const { dir } = find(p, checkName(name))
    const err = await opts.open(join(dir, 'SKILL.md'))
    if (err) throw new Error(err)
  }

  return { archive, copy, skillOpen }
}
