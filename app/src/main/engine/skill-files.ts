/** The engine's own rules for a folder of skills (agent/skill_utils.py and tools/skills_sync.py): which ones it finds, what it
 * calls them, and which are as it shipped them. Reads only, and follows no link to a folder. */
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import { basename, join } from 'node:path'
import { parse } from 'yaml'

export interface SkillFolder {
  /** From the root, '' for the root itself. */
  path: string
  name: string
}

const CACHES = ['__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache']
const NO_SKILLS_IN = new Set([
  ...CACHES, '.git', '.github', '.hub', '.archive', '.curator_backups', '.locks', '.hermes-dist', '.venv', 'venv', 'node_modules', 'site-packages', '.tox', '.nox'
])
/** Inside a skill these hold its own files. */
const SKILL_PARTS = new Set(['references', 'templates', 'assets', 'scripts'])

export async function findSkills(root: string): Promise<SkillFolder[]> {
  const out: SkillFolder[] = []
  const walk = async (path: string): Promise<void> => {
    const entries = await fs.readdir(join(root, path), { withFileTypes: true }).catch(() => [])
    const isSkill = entries.some((e) => e.name === 'SKILL.md' && e.isFile())
    const bytes = isSkill ? await fs.readFile(join(root, path, 'SKILL.md')).catch(() => null) : null
    if (bytes) out.push({ path, name: declaredName(bytes) ?? basename(join(root, path)) })
    for (const e of entries) {
      if (e.isDirectory() && !NO_SKILLS_IN.has(e.name) && !(isSkill && SKILL_PARTS.has(e.name))) await walk(join(path, e.name))
    }
  }
  await walk('')
  return out
}

/** The text between the first two `---` of a SKILL.md, or null. */
function frontMatter(text: string): string | null {
  const end = text.startsWith('---') ? /\n---\s*\n/.exec(text.slice(3)) : null
  return end && text.slice(3, 3 + end.index)
}

/** The `name` in the front matter, or null when there is none: the folder's name counts then. */
export function declaredName(skillMd: Buffer): string | null {
  const block = frontMatter(new TextDecoder().decode(skillMd))
  if (block === null) return null
  let name: unknown
  try {
    name = (parse(block, { logLevel: 'error' }) as { name?: unknown } | null)?.name
  } catch {
    // No valid YAML: the engine takes it line by line, and the last one counts.
    const line = block.split('\n').filter((l) => /^\s*name\s*:/.test(l)).pop()
    name = line?.slice(line.indexOf(':') + 1).trim().replace(/^(["'])(.*)\1$/, '$2')
  }
  return name === undefined || name === null || name === '' ? null : String(name)
}

/** A name on one line, up to the end of its value: in quotes, or plain with at most a comment behind it. */
const NAME_LINE = /^name:[ \t]+(?:"[^"\\\r\n]+(?=")|'[^'\r\n]+(?=')|[^\s"'&*!|>%@`{}[\],?#-][^\r\n]*?(?=[ \t]*(?:[ \t]#[^\r\n]*)?\r?(?:\n|$)))/m

/** The file with `suffix` at the end of its name and every other byte as it was. One without a name comes back unchanged;
 * null when the name is not written plainly on one line. */
export function withNameSuffix(skillMd: Buffer, suffix: string): Buffer | null {
  const name = declaredName(skillMd)
  if (name === null) return skillMd
  // One character per byte, so that what is not UTF-8 stays too.
  const bytes = skillMd.toString('latin1')
  const start = (bytes.startsWith('\xef\xbb\xbf') ? 3 : 0) + 3
  const found = NAME_LINE.exec(frontMatter(bytes.slice(start - 3)) ?? '')
  if (!found) return null
  const at = start + found.index + found[0].length
  const out = Buffer.from(bytes.slice(0, at) + suffix + bytes.slice(at), 'latin1')
  return declaredName(out) === name + suffix ? out : null
}

/** Whether the skill is as the engine put it there, by the hash that it noted then. Its update replaces only such a one, and
 * leaves any other at that place, or of that name, alone. */
export async function isStockSkill(root: string, skill: SkillFolder): Promise<boolean> {
  const manifest = await fs.readFile(join(root, '.bundled_manifest'), 'utf8').catch(() => '')
  for (const line of manifest.replace(/^﻿/, '').split('\n')) {
    const colon = line.indexOf(':')
    const origin = line.slice(colon + 1).trim()
    if (colon < 0 || line.slice(0, colon).trim() !== skill.name || !origin) continue
    return (await folderHash(join(root, skill.path), false)) === origin || (await folderHash(join(root, skill.path), true)) === origin
  }
  return false
}

/** `dir_hash` of the engine. */
async function folderHash(folder: string, caches: boolean): Promise<string> {
  const files: string[][] = []
  const isFile = (path: string[]) => fs.stat(join(folder, ...path)).then((s) => s.isFile(), () => false)
  const walk = async (path: string[]): Promise<void> => {
    for (const e of await fs.readdir(join(folder, ...path), { withFileTypes: true })) {
      const at = [...path, e.name]
      if (e.isDirectory()) {
        if (caches || !CACHES.includes(e.name)) await walk(at)
      } else if (await isFile(at)) {
        const source = /\.py[co]$/.test(e.name) && [...path, e.name.slice(0, -1)]
        if (caches || !source || !(await isFile(source))) files.push(at)
      }
    }
  }
  await walk([])
  const md5 = createHash('md5')
  for (const file of files.sort(byParts)) {
    md5.update(file.join('/'))
    md5.update(await fs.readFile(join(folder, ...file)))
  }
  return md5.digest('hex')
}

/** As Python sorts paths: folder by folder, each by its characters' numbers. */
function byParts(a: string[], b: string[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const order = Buffer.compare(Buffer.from(a[i]), Buffer.from(b[i]))
    if (order) return order
  }
  return a.length - b.length
}
