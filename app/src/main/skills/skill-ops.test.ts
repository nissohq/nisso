// @vitest-environment node
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSkillOps } from './skill-ops'

let root: string
let outside: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'skillops-'))
  outside = mkdtempSync(join(tmpdir(), 'skillops-out-'))
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  rmSync(outside, { recursive: true, force: true })
})

const dir = (profile: string) => (profile === 'default' ? join(root, 'skills') : join(root, 'profiles', profile, 'skills'))
function skill(profile: string, rel: string, body = '# s'): string {
  const d = join(dir(profile), rel)
  mkdirSync(join(d, 'references'), { recursive: true })
  writeFileSync(join(d, 'SKILL.md'), body)
  writeFileSync(join(d, 'references', 'a.md'), 'ref')
  return d
}
const ops = (open = vi.fn(async () => '')) => ({ ...createSkillOps({ root, now: () => 1_800_000_000, open }), open })

describe('skillArchive', () => {
  it('moves the folder to skills/.archive/<name>-<unix>', async () => {
    const d = skill('mira', 'research/web-sage')
    await ops().archive('mira', 'web-sage')
    expect(existsSync(d)).toBe(false)
    const arch = join(dir('mira'), '.archive', 'web-sage-1800000000')
    expect(readFileSync(join(arch, 'SKILL.md'), 'utf8')).toBe('# s')
    expect(existsSync(join(arch, 'references', 'a.md'))).toBe(true)
  })
  it('finds a top-level skill and the default profile', async () => {
    skill('default', 'plain')
    await ops().archive('default', 'plain')
    expect(readdirSync(join(dir('default'), '.archive'))).toEqual(['plain-1800000000'])
  })
  it('unknown skill: Hungarian error', async () => {
    mkdirSync(dir('mira'), { recursive: true })
    await expect(ops().archive('mira', 'nope')).rejects.toThrow(/skills\.notFound/)
  })
})

describe('skillCopy', () => {
  it('copies into the other profiles, keeping the category', async () => {
    skill('mira', 'research/web-sage', 'v1')
    mkdirSync(dir('nim'), { recursive: true })
    const r = await ops().copy('mira', 'web-sage', ['nim'], false)
    expect(r).toEqual({ copied: ['nim'], exists: [] })
    expect(readFileSync(join(dir('nim'), 'research', 'web-sage', 'SKILL.md'), 'utf8')).toBe('v1')
    expect(existsSync(join(dir('nim'), 'research', 'web-sage', 'references', 'a.md'))).toBe(true)
    expect(existsSync(join(dir('mira'), 'research', 'web-sage'))).toBe(true)
  })
  it('an existing target without overwrite is reported and left alone', async () => {
    skill('mira', 'web-sage', 'new')
    skill('nim', 'web-sage', 'old')
    skill('basil', 'x')
    mkdirSync(dir('abby'), { recursive: true })
    const r = await ops().copy('mira', 'web-sage', ['nim', 'abby'], false)
    expect(r).toEqual({ copied: ['abby'], exists: ['nim'] })
    expect(readFileSync(join(dir('nim'), 'web-sage', 'SKILL.md'), 'utf8')).toBe('old')
  })
  it('overwrite replaces the target folder and archives the old one', async () => {
    skill('mira', 'web-sage', 'new')
    const t = skill('nim', 'web-sage', 'old')
    writeFileSync(join(t, 'stale.md'), 'x')
    const r = await ops().copy('mira', 'web-sage', ['nim'], true)
    expect(r).toEqual({ copied: ['nim'], exists: [] })
    expect(readFileSync(join(t, 'SKILL.md'), 'utf8')).toBe('new')
    expect(existsSync(join(t, 'stale.md'))).toBe(false)
    const arch = join(dir('nim'), '.archive', 'web-sage-1800000000')
    expect(readFileSync(join(arch, 'SKILL.md'), 'utf8')).toBe('old')
    expect(existsSync(join(arch, 'stale.md'))).toBe(true)
  })
  it('the source profile in the list is skipped; an unknown target profile is an error', async () => {
    skill('mira', 'web-sage')
    expect(await ops().copy('mira', 'web-sage', ['mira'], false)).toEqual({ copied: [], exists: [] })
    await expect(ops().copy('mira', 'web-sage', ['ghost'], false)).rejects.toThrow(/skills\.unknownProfile/)
  })
})

describe('skillOpen', () => {
  it('opens the SKILL.md', async () => {
    const d = skill('mira', 'web-sage')
    const o = ops()
    await o.skillOpen('mira', 'web-sage')
    expect(o.open).toHaveBeenCalledWith(join(d, 'SKILL.md'))
  })
  it('surfaces an opener error', async () => {
    skill('mira', 'web-sage')
    await expect(ops(vi.fn(async () => 'missing app')).skillOpen('mira', 'web-sage')).rejects.toThrow('missing app')
  })
})

describe('path attacks are refused', () => {
  it.each(['', '  ', '..', '../x', 'a/b', 'a\\b', '.archive', '.hidden', 'x/../..', 'a\0b', '/etc'])('name %j', async (name) => {
    skill('mira', 'ok')
    mkdirSync(dir('nim'), { recursive: true })
    const o = ops()
    await expect(o.archive('mira', name)).rejects.toThrow()
    await expect(o.copy('mira', name, ['nim'], true)).rejects.toThrow()
    await expect(o.skillOpen('mira', name)).rejects.toThrow()
    expect(existsSync(join(dir('mira'), 'ok', 'SKILL.md'))).toBe(true)
  })
  it.each(['../nim', '..', 'a/b', '', '.hidden'])('profile %j', async (p) => {
    skill('mira', 'ok')
    const o = ops()
    await expect(o.archive(p, 'ok')).rejects.toThrow()
    await expect(o.copy(p, 'ok', ['mira'], false)).rejects.toThrow()
    await expect(o.copy('mira', 'ok', [p], false)).rejects.toThrow()
    await expect(o.skillOpen(p, 'ok')).rejects.toThrow()
  })
  it('a skill folder that is a symlink out of the skills dir is not touched', async () => {
    mkdirSync(join(outside, 'victim'), { recursive: true })
    writeFileSync(join(outside, 'victim', 'SKILL.md'), 'secret')
    mkdirSync(dir('mira'), { recursive: true })
    symlinkSync(join(outside, 'victim'), join(dir('mira'), 'evil'))
    const o = ops()
    await expect(o.archive('mira', 'evil')).rejects.toThrow()
    await expect(o.skillOpen('mira', 'evil')).rejects.toThrow()
    await expect(o.copy('mira', 'evil', ['mira'], false)).rejects.toThrow()
    expect(existsSync(join(outside, 'victim', 'SKILL.md'))).toBe(true)
  })
})
