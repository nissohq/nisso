// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { HubUnreachable } from './client'
import { copyName, fileSync } from './file-sync'
import { isTreePath, localTree, shaOf, type Tree, type TreeList } from './tree'

const dirs: string[] = []
const tmp = (): string => {
  const d = fs.mkdtempSync(join(tmpdir(), 'nisso-files-'))
  dirs.push(d)
  return d
}
afterEach(() => dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })))

const OLD = Date.now() - 3600_000

function side(machine: string, limits?: Parameters<typeof localTree>[0]['limits']) {
  const base = tmp()
  const s = { dir: join(base, 'Nisso'), bin: join(base, 'bin'), put, get, del, all, tree: null as unknown as Tree }
  fs.mkdirSync(s.dir)
  fs.mkdirSync(s.bin)
  // A minute ahead: what the test has just written counts as settled.
  s.tree = localTree({ machine, root: () => s.dir, cacheFile: join(base, 'cache.json'), trash: async (p) => fs.renameSync(p, join(s.bin, basename(p))), now: () => Date.now() + 60_000, limits: { keepFree: 0, ...limits } })
  function put(rel: string, text: string, at = OLD): void {
    const f = join(s.dir, rel)
    fs.mkdirSync(dirname(f), { recursive: true })
    fs.writeFileSync(f, text)
    fs.utimesSync(f, new Date(at), new Date(at))
  }
  function get(rel: string): string | null {
    return fs.existsSync(join(s.dir, rel)) ? fs.readFileSync(join(s.dir, rel), 'utf8') : null
  }
  function del(rel: string): void {
    fs.rmSync(join(s.dir, rel), { recursive: true })
  }
  function all(): string[] {
    return (fs.readdirSync(s.dir, { recursive: true, withFileTypes: true }) as fs.Dirent[]).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name).slice(s.dir.length + 1)).sort()
  }
  return s
}

function pair(limits?: Parameters<typeof localTree>[0]['limits']) {
  const mac = side('mac', limits)
  const vps = side('vps', limits)
  const conflicts: { path: string; copy: string; lost: string }[] = []
  const stateFile = join(tmp(), 'files-state.json')
  const make = (over: Partial<{ mac: Tree; vps: Tree }> = {}) => fileSync({ stateFile, mac: mac.tree, vps: vps.tree, ...over, events: { conflict: (c) => conflicts.push(c) }, log: () => undefined })
  return { mac, vps, conflicts, make, pass: () => make().pass() }
}

describe('the documents folder on two machines', () => {
  it('new, changed and moved files go over both ways, with their date', async () => {
    const t = pair()
    t.mac.put('plan.md', 'a')
    t.vps.put('hk/report.md', 'b')
    expect(await t.pass()).toMatchObject({ held: null, copied: 2 })
    expect(t.vps.get('plan.md')).toBe('a')
    expect(t.mac.get('hk/report.md')).toBe('b')
    expect(Math.round(fs.statSync(join(t.vps.dir, 'plan.md')).mtimeMs)).toBe(OLD)
    t.vps.put('plan.md', 'a2', OLD + 5000)
    t.mac.del('hk')
    t.mac.put('new/report.md', 'b')
    await t.pass()
    expect(t.mac.get('plan.md')).toBe('a2')
    expect(t.vps.all()).toEqual(['new/report.md', 'plan.md'])
    // The emptied folder went too; the file is in the Trash.
    expect(fs.existsSync(join(t.vps.dir, 'hk'))).toBe(false)
    expect(fs.readdirSync(t.vps.bin)).toEqual(['report.md'])
    expect(await t.pass()).toMatchObject({ copied: 0, trashed: 0 })
  })

  it('a file changed on both keeps both versions on both machines, and the owner hears of it once', async () => {
    const t = pair()
    t.mac.put('plan.md', 'a')
    await t.pass()
    t.mac.put('plan.md', 'mac', OLD + 1000)
    t.vps.put('plan.md', 'vps', OLD + 9000)
    await t.pass()
    const copy = copyName('plan.md', 'mac', OLD + 1000)
    for (const s of [t.mac, t.vps]) {
      expect(s.get('plan.md')).toBe('vps')
      expect(s.get(copy)).toBe('mac')
    }
    expect(t.conflicts).toEqual([{ path: 'plan.md', copy, lost: 'mac' }])
    expect(await t.pass()).toMatchObject({ copied: 0 })
    expect(t.conflicts).toHaveLength(1)
  })

  it('a conflict that is cut off after the copy ends the same way, with one copy', async () => {
    const t = pair()
    t.mac.put('plan.md', 'mac', OLD)
    t.vps.put('plan.md', 'vps', OLD + 9000)
    const cut: Tree = {
      ...t.mac.tree,
      write: async (p, ...a) => {
        if (p === 'plan.md') throw new HubUnreachable('cut')
        return t.mac.tree.write(p, ...a)
      }
    }
    await expect(t.make({ mac: cut }).pass()).rejects.toThrow(HubUnreachable)
    expect(t.mac.get('plan.md')).toBe('mac')
    await t.pass()
    expect(t.mac.all()).toEqual(['plan.md', copyName('plan.md', 'mac', OLD)].sort())
    expect(t.vps.all()).toEqual(t.mac.all())
  })

  it('deleted on one and changed on the other: it stays', async () => {
    const t = pair()
    t.mac.put('a.md', 'a')
    await t.pass()
    t.mac.del('a.md')
    t.vps.put('a.md', 'a2', OLD + 1)
    await t.pass()
    expect(t.mac.get('a.md')).toBe('a2')
  })

  it('a folder that is missing or suddenly empty deletes nothing', async () => {
    const t = pair()
    for (const n of ['a', 'b', 'c']) t.mac.put(`${n}.md`, n)
    await t.pass()
    fs.renameSync(t.mac.dir, `${t.mac.dir}-away`)
    expect(await t.pass()).toMatchObject({ held: 'missing' })
    fs.mkdirSync(t.mac.dir)
    expect(await t.pass()).toMatchObject({ held: 'empty' })
    expect(t.vps.all()).toEqual(['a.md', 'b.md', 'c.md'])
  })

  it('with another folder nothing agreed on before counts: a new VPS gets the files, the Mac loses none', async () => {
    const t = pair()
    for (const n of ['a', 'b', 'c']) t.mac.put(`${n}.md`, n)
    await t.pass()
    const fresh = side('vps2')
    await t.make({ vps: fresh.tree }).pass()
    expect(fresh.all()).toEqual(['a.md', 'b.md', 'c.md'])
    expect(t.mac.all()).toEqual(['a.md', 'b.md', 'c.md'])
  })

  it('a file changed since it was listed is not replaced', async () => {
    const t = pair()
    t.mac.put('a.md', 'a')
    await t.pass()
    t.mac.put('a.md', 'a2', OLD + 1)
    const late: Tree = {
      ...t.vps.tree,
      write: async (...a) => {
        t.vps.put('a.md', 'bot', OLD + 2)
        return t.vps.tree.write(...a)
      }
    }
    await t.make({ vps: late }).pass()
    expect(t.vps.get('a.md')).toBe('bot')
    await t.pass()
    expect(t.vps.all()).toHaveLength(2)
  })

  it('hidden files, node_modules, links and big files stay where they are', async () => {
    const t = pair({ file: 5 })
    t.mac.put('.DS_Store', 'x')
    t.mac.put('.git/config', 'x')
    t.mac.put('app/node_modules/x.js', 'x')
    t.mac.put('nagy.mov', '123456')
    t.mac.put('jo.md', 'x')
    fs.symlinkSync('/etc/hosts', join(t.mac.dir, 'link.md'))
    expect(await t.pass()).toMatchObject({ copied: 1, tooBig: ['nagy.mov'] })
    expect(t.vps.all()).toEqual(['jo.md'])
  })

  it('a folder that is too much does not travel, and a full disk says so', async () => {
    const t = pair({ files: 1 })
    t.mac.put('a.md', 'a')
    t.mac.put('b.md', 'b')
    expect(await t.pass()).toMatchObject({ held: 'over' })
    const f = pair({ keepFree: Number.MAX_SAFE_INTEGER })
    f.mac.put('a.md', 'a')
    expect(await f.pass()).toMatchObject({ full: true, copied: 0 })
  })

  it('a file saved a moment ago waits', async () => {
    const t = pair()
    const now = localTree({ machine: 'mac', root: () => t.mac.dir, cacheFile: join(tmp(), 'c.json'), trash: async () => undefined })
    t.mac.put('a.md', 'a')
    expect(await now.list()).toMatchObject({ files: [], busy: ['a.md'] })
  })

  it('an accented name in either form is one file', async () => {
    const t = pair()
    t.mac.put('Škola.md'.normalize('NFD'), 'a')
    t.vps.put('Škola.md'.normalize('NFC'), 'a')
    expect(await t.pass()).toMatchObject({ copied: 0, trashed: 0 })
    expect(t.conflicts).toEqual([])
  })
})

describe('what a review found (2026-12-23)', () => {
  it('a new name in upper or lower case only, while the old one is still busy, deletes nothing', async () => {
    const t = pair()
    t.mac.put('Foo.md', 'x')
    await t.pass()
    fs.renameSync(join(t.vps.dir, 'Foo.md'), join(t.vps.dir, 'between'))
    fs.renameSync(join(t.vps.dir, 'between'), join(t.vps.dir, 'foo.md'))
    const busy: Tree = { ...t.mac.tree, list: async () => ({ ...((await t.mac.tree.list()) as TreeList), files: [], busy: ['Foo.md'] }) }
    await t.make({ mac: busy }).pass()
    await t.pass()
    await t.pass()
    expect(t.mac.all()).toEqual(['foo.md'])
    expect(t.vps.all()).toEqual(['foo.md'])
  })

  it('one new file does not make an emptied folder a good one; a move of everything does', async () => {
    const t = pair()
    for (let i = 0; i < 5; i++) t.mac.put(`a${i}.md`, `x${i}`)
    await t.pass()
    for (let i = 0; i < 5; i++) t.vps.del(`a${i}.md`)
    t.vps.put('new.md', 'n')
    expect((await t.pass()).held).toBe('empty')
    expect(t.mac.all()).toHaveLength(5)
    // Emptied on both: the owner did it, and the sync goes on.
    for (let i = 0; i < 5; i++) t.mac.del(`a${i}.md`)
    expect((await t.pass()).held).toBeNull()
    expect(t.mac.all()).toEqual(['new.md'])

    const u = pair()
    for (let i = 0; i < 5; i++) u.mac.put(`a${i}.md`, `x${i}`)
    await u.pass()
    fs.mkdirSync(join(u.mac.dir, 'old'))
    for (let i = 0; i < 5; i++) fs.renameSync(join(u.mac.dir, `a${i}.md`), join(u.mac.dir, 'old', `a${i}.md`))
    expect((await u.pass()).held).toBeNull()
    expect(u.vps.all()).toEqual([0, 1, 2, 3, 4].map((i) => `old/a${i}.md`))
  })

  it('a file that fails holds up no other; it is tried less and less, and the owner hears of it', async () => {
    const t = pair()
    t.mac.put('bad.md', '1')
    t.mac.put('good.md', '2')
    let clock = 0
    let tries = 0
    const vps: Tree = { ...t.vps.tree, write: async (p, ...a) => (p === 'bad.md' ? (tries++, Promise.reject(new Error('EACCES'))) : t.vps.tree.write(p, ...a)) }
    const s = fileSync({ stateFile: join(tmp(), 's.json'), mac: t.mac.tree, vps, log: () => undefined, now: () => clock })
    expect((await s.pass()).stuck).toEqual([])
    expect(t.vps.all()).toEqual(['good.md'])
    let last = await s.pass()
    for (let i = 0; i < 20; i++) (clock += 30_000, (last = await s.pass()))
    expect(last.stuck).toEqual(['bad.md'])
    expect(tries).toBeLessThan(8)
    t.mac.put('bad.md', 'changed')
    const was = tries
    await s.pass()
    expect(tries).toBe(was + 1)
  })

  it('the other machine going away ends the pass', async () => {
    const t = pair()
    t.mac.put('a.md', '1')
    t.mac.put('b.md', '2')
    const write = vi.fn(async () => Promise.reject(new HubUnreachable('TimeoutError')))
    await expect(t.make({ vps: { ...t.vps.tree, write } }).pass()).rejects.toThrow()
    expect(write).toHaveBeenCalledTimes(1)
  })

  it('after a full disk nothing is sent for ten minutes', async () => {
    const t = pair()
    t.mac.put('a.md', '1')
    let clock = 0
    const write = vi.fn(async () => 'full' as const)
    const s = fileSync({ stateFile: join(tmp(), 's.json'), mac: t.mac.tree, vps: { ...t.vps.tree, write }, log: () => undefined, now: () => clock })
    for (let i = 0; i < 4; i++) (expect((await s.pass()).full).toBe(true), (clock += 30_000))
    expect(write).toHaveBeenCalledTimes(1)
    clock += 10 * 60_000
    await s.pass()
    expect(write).toHaveBeenCalledTimes(2)
  })
})

describe('a path from the other machine', () => {
  it('cannot lead out of the folder, nor through a link', async () => {
    for (const p of ['../x', '/etc/x', 'a//b', 'a/../b', '.ssh/x', 'a\\b', '', 'a/', 5]) expect(isTreePath(p)).toBe(false)
    const s = side('vps')
    const out = tmp()
    fs.symlinkSync(out, join(s.dir, 'ki'))
    const d = Buffer.from('x')
    expect(await s.tree.write('ki/x.md', d, shaOf(d), null, OLD)).toBe('changed')
    expect(await s.tree.write('../x.md', d, shaOf(d), null, OLD)).toBe('changed')
    expect(fs.readdirSync(out)).toEqual([])
    fs.writeFileSync(join(out, 'secret'), 'x')
    expect(await s.tree.read('ki/secret', shaOf(d))).toBeNull()
  })
})
