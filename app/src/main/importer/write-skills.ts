import fs from 'node:fs/promises'
import { basename, join, relative } from 'node:path'
import { LocalizedError } from '../../shared/i18n/errors'
import { assertBuiltinPath, inside, type BuiltinLayout } from '../engine/paths'
import { declaredName, findSkills, isStockSkill, withNameSuffix, type SkillFolder } from '../engine/skill-files'
import { logFailure, nameParts, statNoLink, targetIn, type WriterReport, type WriterWarning } from './stage'

/** Set aside, a skill keeps its path in this folder of the bot. The engine looks for skills in `skills` only. */
const ASIDE = 'skills.before-import'
const SUFFIX = '-imported'

/**
 * Copies the chosen skills of the stage into the bot's `skills` folder. One that is there with the same content is left
 * as it is. The engine loads no skill by a name that two have, so when one here has its path or its name:
 * - an unmodified one of the engine makes way (`replacedStock`), and goes to `skills.before-import`;
 * - next to any other, the new one becomes `<name>-imported`, also in its SKILL.md (`renamed`, or `nameClash` when the name
 *   is not written so that it can be changed). Once that exists nothing more is added.
 *
 * A chosen one that is not in the stage ships with the engine, so the bot has it. Without `keys` the credential files stay
 * behind (`needsKeys`); a later call with them adds what is missing. `name` in the report is the skill's id, or
 * `<id>/<path>` for a file that could not come or a skill inside it.
 *
 * `renames` has the skills that the bot cannot load as the agent did: the old name and path, and what to call each one now.
 * They and the warnings are also there for a skill that an earlier run brought, which may have been cut off.
 */
export async function writeSkills(
  stage: string, profileDir: string, chosen: string[], keys: boolean, layout: BuiltinLayout
): Promise<WriterReport & { renames: Record<string, string> }> {
  const profile = assertBuiltinPath(profileDir, layout)
  const report: WriterReport = { done: 0, skipped: [] }
  const warnings: WriterWarning[] = []
  const settled = new Map<string, Outcome>()
  const add = (id: string, outcome: Outcome, rows: Row[]) => {
    if (outcome === 'done') report.done++
    else report.skipped.push({ name: id, reason: 'exists' })
    report.skipped.push(...rows)
  }
  const ctx: Context = { stage: assertBuiltinPath(stage, layout), profile, layout, keys, here: await findSkills(join(profile, 'skills')), aside: await findSkills(join(profile, ASIDE)), renames: new Map() }
  // Sorted: a skill comes before those in its own folder, which come along with it.
  for (const id of [...new Set(chosen)].sort()) {
    const parent = [...settled.keys()].find((k) => id.startsWith(`${k}/`))
    if (parent) {
      add(id, settled.get(parent)!, [])
      continue
    }
    try {
      const r = await writeSkill(ctx, id)
      if (r.staged) settled.set(id, r.outcome)
      add(id, r.outcome, r.rows)
      warnings.push(...r.warnings)
    } catch (e) {
      logFailure('a skill could not be written', e)
      report.skipped.push({ name: id, reason: 'failed' })
    }
  }
  return { ...report, ...(warnings.length ? { warnings } : {}), renames: Object.fromEntries(ctx.renames) }
}

type Row = WriterReport['skipped'][number]
type Outcome = 'done' | 'exists'

interface Context {
  stage: string
  profile: string
  layout: BuiltinLayout
  keys: boolean
  /** The skills the engine finds in the bot now. */
  here: SkillFolder[]
  /** Those of the engine that had to make way. */
  aside: SkillFolder[]
  renames: Map<string, string>
}

/** The engine finds a skill by its name and by its folder's. */
const shareName = (a: SkillFolder, b: SkillFolder): boolean => [b.name, basename(b.path)].includes(a.name) || basename(a.path) === b.name

async function writeSkill(ctx: Context, id: string): Promise<{ outcome: Outcome; rows: Row[]; staged: boolean; warnings: WriterWarning[] }> {
  const { stage, layout, keys } = ctx
  const parts = nameParts(id)
  if (!parts) throw new LocalizedError('engine.pathOutside')
  const skills = join(ctx.profile, 'skills')
  const source = join(stage, 'skills', ...parts)
  const there = statNoLink(stage, ['skills', ...parts])
  // Its folder can be there for a skill inside it only.
  if (there === 'missing' || (there && statNoLink(source, ['SKILL.md']) === 'missing')) return { outcome: 'exists', rows: [], staged: false, warnings: [] }
  if (!there?.isDirectory()) throw new LocalizedError('engine.pathOutside')
  if (parts.length > 1 && statNoLink(skills, parts.slice(0, -1)) === null) throw new LocalizedError('engine.pathOutside')

  const tree = await readTree(source)
  const secrets = tree.entries.filter((e) => e.secret && e.kind !== 'dir')
  const lost = tree.lost.map((path): Row => ({ name: `${id}/${path}`, reason: 'unreadable' }))
  const result = (outcome: Outcome, root: string, missing: Entry[]) => ({
    staged: true, outcome, warnings: tell(root), rows: missing.length ? [{ name: id, reason: 'needsKeys', missing: missing.map((e) => e.path) } as Row, ...lost] : lost
  })
  /** The end of the matter when the skill is at `path`, as it should be there. */
  const ifSame = async (path: string[], changed: Changed) => {
    const dest = join(skills, ...path)
    if (!(await lstat(dest))?.isDirectory() || !(await sameTree(tree, source, dest, changed))) return null
    const missing: Entry[] = []
    for (const e of secrets) if (!(await lstat(join(dest, e.path)))) missing.push(e)
    if (!keys || !missing.length) return result('exists', path.join('/'), missing)
    for (const e of missing) {
      const to = targetIn(dest, e.path.split('/'), layout)
      await viaStage(stage, (made) => copyEntry(source, e, made), (made) => fs.rename(made, to))
    }
    return result('done', path.join('/'), [])
  }

  const inStage = await findSkills(source)
  // One inside it keeps its name, since it has no folder of its own to rename.
  const nested = inStage.filter((s) => s.path).map((s) => ({ path: `${id}/${s.path}`, name: s.name }))
  const theirs = { path: id, name: inStage.find((s) => !s.path)?.name ?? basename(id) }
  const importedParts = [...parts.slice(0, -1), parts[parts.length - 1] + SUFFIX]
  const importedId = importedParts.join('/')
  const skillMd = tree.entries.some((e) => e.path === 'SKILL.md' && e.kind === 'file') ? withNameSuffix(await fs.readFile(join(source, 'SKILL.md')), SUFFIX) : null
  const renamed: Changed = new Map(skillMd ? [['SKILL.md', skillMd]] : [])
  /** Notes the new names of the skill at `root` and of those inside it, and returns what there is to say of them. */
  const tell = (root: string): WriterWarning[] => {
    const warnings: WriterWarning[] = []
    if (root === id && ctx.aside.some((s) => s.path === id || shareName(theirs, s))) warnings.push({ name: id, code: 'replacedStock' })
    for (const s of [theirs, ...nested]) {
      const path = root + s.path.slice(id.length)
      const name = ctx.here.find((o) => o.path === path)?.name ?? s.name
      const clash = ctx.here.some((o) => o.path !== root && !o.path.startsWith(`${root}/`) && shareName({ path, name }, o))
      const now = clash ? path : name
      if (now !== s.name) ctx.renames.set(s.name, now)
      if (path !== s.path) ctx.renames.set(s.path, now)
      if (clash || (s === theirs && root === importedId && !skillMd)) warnings.push({ name: s.path, code: 'nameClash' })
      else if (s === theirs && root === importedId) warnings.push({ name: id, code: 'renamed', detail: name })
    }
    return warnings
  }
  const clashes = ctx.here.filter((s) => s.path !== importedId && (s.path === id || shareName(theirs, s)))
  for (const path of new Set([id, ...clashes.map((s) => s.path)])) {
    const r = await ifSame(path.split('/'), new Map())
    if (r) return r
  }

  if (await lstat(join(skills, ...importedParts))) return (await ifSame(importedParts, renamed)) ?? result('exists', importedId, [])

  /** Builds the skill in the stage, so that a run cut off there leaves nothing half done here. */
  const build = (changed: Changed, place: (made: string) => Promise<void>) =>
    viaStage(stage, async (made) => {
      await fs.mkdir(made, { mode: 0o700 })
      for (const e of tree.entries) if (keys || !e.secret) await copyEntry(source, e, join(made, e.path))
      for (const [path, content] of changed) await fs.writeFile(join(made, path), content)
    }, place)

  const isFree = clashes.some((s) => s.path === id) || !(await lstat(join(skills, ...parts)))
  let at = theirs
  if (isFree && (await canMakeWay(ctx, clashes))) {
    await build(new Map(), (made) => replace(ctx, clashes, made, parts))
    ctx.here = ctx.here.filter((s) => !clashes.includes(s))
    ctx.aside.push(...clashes)
  } else {
    await build(renamed, (made) => fs.rename(made, targetIn(skills, importedParts, layout)))
    at = { path: importedId, name: skillMd ? (declaredName(skillMd) ?? basename(importedId)) : theirs.name }
  }
  ctx.here.push(at, ...nested.map((s) => ({ path: at.path + s.path.slice(id.length), name: s.name })))
  return result('done', at.path, keys ? [] : secrets)
}

/** Whether all of them are unmodified ones of the engine, with no other skill inside. */
async function canMakeWay(ctx: Context, ours: SkillFolder[]): Promise<boolean> {
  for (const s of ours) {
    if (ctx.here.some((o) => o.path.startsWith(`${s.path}/`)) || !(await isStockSkill(join(ctx.profile, 'skills'), s))) return false
  }
  return true
}

/** Sets ours aside and moves the new one in. When that fails, ours go back. */
async function replace(ctx: Context, ours: SkillFolder[], made: string, parts: string[]): Promise<void> {
  const skills = join(ctx.profile, 'skills')
  const moved: [from: string, to: string][] = []
  try {
    for (const s of ours) {
      const from = join(skills, s.path)
      const base = targetIn(join(ctx.profile, ASIDE), s.path.split('/'), ctx.layout)
      let to = base
      for (let n = 2; await lstat(to); n++) to = `${base}-${n}`
      await fs.rename(from, to)
      moved.push([from, to])
    }
    await fs.rename(made, targetIn(skills, parts, ctx.layout))
  } catch (e) {
    for (const [from, to] of moved) await fs.rename(to, from).catch((x) => logFailure('a skill could not be put back', x))
    throw e
  }
}

// --- the files of a skill

interface Entry {
  path: string
  kind: 'dir' | 'file' | 'link'
  /** A credential, or a link to one. */
  secret: boolean
  /** Of a link: where it leads, from its own folder. */
  to?: string
}

/** No link is followed, so a loop ends. `lost`: a link that leads out or nowhere, and what is neither file nor folder. */
async function readTree(root: string): Promise<{ entries: Entry[]; lost: string[] }> {
  const real = await fs.realpath(root)
  const entries: Entry[] = []
  const lost: string[] = []
  const walk = async (folder: string): Promise<void> => {
    for (const e of (await fs.readdir(join(real, folder), { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = join(folder, e.name)
      if (e.isDirectory()) {
        entries.push({ path, kind: 'dir', secret: isCredentialFolder(path) })
        await walk(path)
      } else if (e.isFile()) entries.push({ path, kind: 'file', secret: isCredentialFile(path) })
      else {
        const end = e.isSymbolicLink() ? await fs.realpath(join(real, path)).catch(() => null) : null
        if (end === null || !inside(end, real)) lost.push(path)
        else entries.push({ path, kind: 'link', secret: isCredentialFile(path) || ((await fs.stat(end)).isDirectory() ? isCredentialFolder : isCredentialFile)(relative(real, end)), to: relative(join(real, folder), end) || '.' })
      }
    }
  }
  await walk('')
  return { entries, lost }
}

/** `make` writes next to the stage's files, and `place` moves the result over in one step: a run cut off here leaves nothing half done. */
async function viaStage(stage: string, make: (made: string) => Promise<void>, place: (made: string) => Promise<void>): Promise<void> {
  const work = await fs.mkdtemp(join(stage, '.skill-'))
  try {
    await make(join(work, 'made'))
    await place(join(work, 'made'))
  } finally {
    await fs.rm(work, { recursive: true, force: true })
  }
}

async function copyEntry(source: string, e: Entry, to: string): Promise<void> {
  if (e.kind === 'dir') await fs.mkdir(to, { mode: 0o700 })
  else if (e.kind === 'link') await fs.symlink(e.to!, to)
  else {
    await fs.copyFile(join(source, e.path), to)
    await fs.chmod(to, ((await fs.stat(join(source, e.path))).mode & 0o700) | 0o600)
  }
}

/** Made by running or opening a skill, so no difference. */
const isLeftover = (path: string): boolean => /(^|\/)(__pycache__|\.DS_Store)(\/|$)/.test(path)

/** Files whose content differs from the stage's on purpose. */
type Changed = Map<string, Buffer>

/** Whether the skill at `dest` has the same files, but for `changed`. Credentials do not count: they can be missing on either side. */
async function sameTree(tree: { entries: Entry[] }, source: string, dest: string, changed: Changed): Promise<boolean> {
  const files = (entries: Entry[]) => entries.filter((e) => e.kind !== 'dir' && !e.secret && !isLeftover(e.path))
  const [a, b] = [files(tree.entries), files((await readTree(dest)).entries)]
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i].path !== b[i].path || a[i].kind !== b[i].kind || a[i].to !== b[i].to) return false
    const wanted = changed.get(a[i].path)
    const now = join(dest, b[i].path)
    if (a[i].kind === 'file' && !(await (wanted ? fs.readFile(now).then((x) => x.equals(wanted)) : sameFile(join(source, a[i].path), now)))) return false
  }
  return true
}

async function sameFile(a: string, b: string): Promise<boolean> {
  if ((await fs.stat(a)).size !== (await fs.stat(b)).size) return false
  return (await fs.readFile(a)).equals(await fs.readFile(b))
}

async function lstat(path: string) {
  try {
    return await fs.lstat(path)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw e
  }
}

// --- credentials

const ENV_FILE = /\.env(rc)?$|^\.env\./
const ENV_EXAMPLE = /\.(example|sample|template|dist)$/
const KEY_FILE = /\.(pem|key|p8|p12|pfx|ppk|keystore|jks|kdbx)$|^id_(rsa|dsa|ecdsa|ed25519)$/
const LOGIN_FILE = /^([._]netrc|\.pgpass|\.npmrc|\.pypirc|\.git-credentials|\.?credentials)$/
const SECRET_DATA = /^\.?(auth|tokens?|.*[._-]tokens?|credentials?.*|client_secret.*|.*[._-]client_secret|.*oauth_pending|service[-_]account.*|secrets?)\.(json|ya?ml|toml|ini)$/
/** Whole words of the name, for data and text only: `token.py` is code and `tokens.md` is about them. */
const SECRET_WORD = /(^|[^a-z0-9])((api)?keys?|tokens?|secrets?|cookies|credentials?)([^a-z0-9]|$)/
const DATA_OR_NO_TYPE = /^(\.?[^.]+|.+\.(json|txt|ya?ml|toml|ini))$/
const SECRET_FOLDER = /(^|\/)(\.(aws|ssh|gnupg)|\.?(secrets|credentials))\//

/** By name, as the app's own lists (main/files/sensitive.ts, main/apps/store.ts) and the engine's do, but without names
 * that only contain such a word: a missing `keywords.json` would break a skill. */
export function isCredentialFile(path: string): boolean {
  const name = basename(path).toLowerCase()
  if (ENV_FILE.test(name)) return !ENV_EXAMPLE.test(name)
  if (KEY_FILE.test(name) || LOGIN_FILE.test(name) || SECRET_DATA.test(name) || SECRET_FOLDER.test(path.toLowerCase())) return true
  // "apiKey.json" has the word too.
  const words = basename(path).replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase()
  return DATA_OR_NO_TYPE.test(name) && SECRET_WORD.test(words)
}

/** One whose content is secret as a whole. Other names say nothing of a folder: `.env` is often a Python environment. */
const isCredentialFolder = (path: string): boolean => SECRET_FOLDER.test(`${path.toLowerCase()}/`)
