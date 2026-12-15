// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { decodeError } from '../../shared/i18n/errors'
import { nodeExec } from '../exec'
import { BRAIN_FILES, listArchive, packBrain, stageBrain, swapBrain, undoBrain } from './brain-archive'
import { rawTar } from './test-tar'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})
function tmp(): string {
  const d = fs.mkdtempSync(join(os.tmpdir(), 'brain-'))
  dirs.push(d)
  return d
}
const tar = nodeExec()

/** A fake userData with every brain file plus the machine-local ones. */
function fakeUserData(): string {
  const ud = tmp()
  for (const f of BRAIN_FILES) {
    if (f.endsWith('/')) {
      fs.mkdirSync(join(ud, f, 'sub'), { recursive: true })
      fs.writeFileSync(join(ud, f, 'sub', 'x.txt'), f)
    } else fs.writeFileSync(join(ud, f), `{"f":"${f}"}`)
  }
  fs.mkdirSync(join(ud, 'homebase'))
  fs.writeFileSync(join(ud, 'homebase', 'machine-id'), 'mid')
  fs.writeFileSync(join(ud, 'homebase', 'home.json'), '{}')
  fs.writeFileSync(join(ud, 'tokens.bin'), 'sealed')
  fs.mkdirSync(join(ud, 'engine'))
  fs.writeFileSync(join(ud, 'engine', 'serve-token.bin'), 'sealed')
  fs.writeFileSync(join(ud, 'terminals.json'), '{}')
  fs.writeFileSync(join(ud, 'presence.json'), '{}')
  fs.mkdirSync(join(ud, 'agent-state'))
  fs.writeFileSync(join(ud, 'agent-state', 'a.json'), '{}')
  return ud
}

const top = (names: string[]) => [...new Set(names.map((n) => n.replace(/^\.\//, '').split('/')[0]))].sort()

describe('brain archive', () => {
  it('brain pack contains exactly BRAIN_FILES', async () => {
    const ud = fakeUserData()
    const out = join(tmp(), 'brain.tar')
    await packBrain(ud, out, tar)
    const names = await listArchive(out, tar)
    expect(top(names)).toEqual(BRAIN_FILES.map((f) => f.replace(/\/$/, '')).sort())
    const into = join(tmp(), 'stage')
    await stageBrain(out, into, tar)
    for (const f of BRAIN_FILES.filter((f) => !f.endsWith('/'))) expect(fs.readFileSync(join(into, f), 'utf8')).toBe(`{"f":"${f}"}`)
    expect(fs.readFileSync(join(into, 'doc-history', 'sub', 'x.txt'), 'utf8')).toBe('doc-history/')
  })

  it('tokens and machine id are not packed', async () => {
    const ud = fakeUserData()
    const out = join(tmp(), 'brain.tar')
    await packBrain(ud, out, tar)
    const names = (await listArchive(out, tar)).join('\n')
    for (const bad of ['homebase', 'machine-id', 'tokens.bin', 'serve-token.bin', 'terminals.json', 'agent-state', 'presence.json']) {
      expect(names).not.toContain(bad)
    }
  })

  it('packs only what exists (a fresh userData packs an empty archive)', async () => {
    const ud = tmp()
    fs.writeFileSync(join(ud, 'prefs.json'), '{}')
    const out = join(tmp(), 'brain.tar')
    await packBrain(ud, out, tar)
    expect(top(await listArchive(out, tar))).toEqual(['prefs.json'])
    const empty = join(tmp(), 'empty.tar')
    await packBrain(tmp(), empty, tar)
    expect(await listArchive(empty, tar)).toEqual([])
  })

  it('takes an archive of an older app and leaves out the files of removed features', async () => {
    const d = tmp()
    const old = join(d, 'old.tar')
    fs.writeFileSync(old, rawTar([{ name: 'prefs.json', data: '{}' }, { name: 'goals.json', data: '{}' }, { name: 'projects.json', data: '{}' }, { name: 'nisso-projects.json', data: '{}' }]))
    const into = join(d, 'into')
    await stageBrain(old, into, tar)
    expect(fs.readdirSync(into).sort()).toEqual(['nisso-projects.json', 'prefs.json'])
  })

  it('unpack refuses ../ members', async () => {
    for (const name of ['../evil.json', 'prefs.json/../../evil', '/tmp/abs.json', 'unknown.json']) {
      const d = tmp()
      const bad = join(d, 'bad.tar')
      fs.writeFileSync(bad, rawTar([{ name: 'prefs.json', data: '{}' }, { name, data: 'x' }]))
      const into = join(d, 'into')
      fs.mkdirSync(into)
      let err: unknown
      try {
        await stageBrain(bad, into, tar)
      } catch (e) {
        err = e
      }
      expect(decodeError(err)?.code, name).toBe('homebase.archiveUnsafe')
      expect(fs.readdirSync(into), name).toEqual([]) // nothing extracted
      expect(fs.existsSync(join(d, 'evil.json'))).toBe(false)
    }
  })

  it('I3: a symlink or hardlink member fails the restore before the live userData is touched', async () => {
    const cases = [
      [{ name: 'prefs.json', data: '{}' }, { name: 'doc-history', data: '', symlink: '/Users/x/Library/LaunchAgents' }],
      [{ name: 'prefs.json', data: '{}' }, { name: 'published-apps', data: '', symlink: '../outside' }],
      [{ name: 'prefs.json', data: '{}' }, { name: 'state.json', data: '', hardlink: 'prefs.json' }]
    ]
    for (const members of cases) {
      const d = tmp()
      const bad = join(d, 'bad.tar')
      fs.writeFileSync(bad, rawTar(members))
      // What a link could point at must survive the cleanup.
      const outside = join(d, 'outside')
      fs.mkdirSync(outside)
      fs.writeFileSync(join(outside, 'keep.txt'), 'keep')
      let err: unknown
      try {
        await stageBrain(bad, join(d, 'stage'), tar)
      } catch (e) {
        err = e
      }
      expect(decodeError(err)?.code, members[1].name).toBe('homebase.archiveUnsafe')
      expect(fs.existsSync(join(d, 'stage')), 'staging cleaned up').toBe(false)
      expect(fs.readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('keep')
    }
  })

  it('I3: swap keeps the target\'s own files until commit and undo puts them back', async () => {
    const src = fakeUserData()
    const out = join(tmp(), 'brain.tar')
    await packBrain(src, out, tar)
    const target = tmp()
    fs.writeFileSync(join(target, 'prefs.json'), 'TARGET-PREFS')
    fs.writeFileSync(join(target, 'mcp.json'), 'TARGET-MCP')
    const work = tmp()
    await stageBrain(out, join(work, 'stage'), tar)
    const names = swapBrain(join(work, 'stage'), target, join(work, 'before'))
    expect(names.sort()).toEqual(BRAIN_FILES.map((f) => f.replace(/\/$/, '')).sort())
    expect(fs.readFileSync(join(target, 'prefs.json'), 'utf8')).toBe('{"f":"prefs.json"}')
    expect(fs.readFileSync(join(work, 'before', 'prefs.json'), 'utf8')).toBe('TARGET-PREFS')
    undoBrain(target, join(work, 'before'), join(work, 'aside'))
    expect(fs.readFileSync(join(target, 'prefs.json'), 'utf8')).toBe('TARGET-PREFS')
    expect(fs.readFileSync(join(target, 'mcp.json'), 'utf8')).toBe('TARGET-MCP')
    // Files the target did not have before are gone from userData, kept aside (never deleted).
    expect(fs.existsSync(join(target, 'asks.json'))).toBe(false)
    expect(fs.readFileSync(join(work, 'aside', 'asks.json'), 'utf8')).toBe('{"f":"asks.json"}')
  })
})
