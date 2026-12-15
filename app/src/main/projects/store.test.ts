import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { freezeStateFiles, StateFile } from '../state-file'
import { PROJECT_COLORS, projectRev, type ItemRef } from '../../shared/projects'
import { DELETED_KEPT, ProjectStore, storedName } from './store'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})
function newFile(): StateFile {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'projects-'))
  dirs.push(d)
  return new StateFile(path.join(d, 'nisso-projects.json'))
}
function make(file = newFile()) {
  let n = 0
  return { file, store: new ProjectStore(file, { now: () => 1000 + n, newId: () => `p_${String(++n).padStart(12, '0')}` }) }
}
const s1: ItemRef = { kind: 'session', key: 'neo/s1' }

describe('ProjectStore', () => {
  it('creates, lists, gets and updates', () => {
    const { store } = make()
    const p = store.create({ name: ' Café Menu ', description: 'd' }, 'neo')
    expect(p).toMatchObject({ slug: 'cafe-menu', folder: 'cafe-menu', name: 'Café Menu', board: null, createdBy: 'neo', archived: false })
    expect(PROJECT_COLORS).toContain(p.color)
    expect(store.get(p.id)).toEqual(p)
    const u = store.update(p.id, { name: 'New', archived: true, board: 'b' })
    expect(u).toMatchObject({ name: 'New', slug: p.slug, archived: true, board: 'b' })
    expect(store.list()).toEqual([])
    expect(store.list({ archived: true })).toHaveLength(1)
    expect(() => store.update('nope', {})).toThrow()
  })

  it('makes ids p_ + 12 hex by default', () => {
    const store = new ProjectStore(newFile())
    expect(store.create({ name: 'x' }, null).id).toMatch(/^p_[0-9a-f]{12}$/)
  })

  it('validates input', () => {
    const { store } = make()
    expect(() => store.create({ name: '  ' }, null)).toThrow()
    expect(() => store.create({ name: 'x'.repeat(61) }, null)).toThrow()
    expect(() => store.create({ name: 'x', color: 'red' }, null)).toThrow()
    expect(() => store.create({ name: '\u200b\u2060', color: PROJECT_COLORS[0] }, null)).toThrow('projects.nameInvalid')
    expect(() => store.create({ name: 'x', description: 'y'.repeat(4001) }, null)).toThrow()
    expect(() => store.create({ name: 'x', folder: '../out' }, null)).toThrow()
    expect(() => store.create({ name: 'x', folder: '/abs' }, null)).toThrow()
    expect(store.create({ name: 'x'.repeat(60) }, null).name).toHaveLength(60)
  })

  it('keeps an item in at most one project', () => {
    const { store } = make()
    const a = store.create({ name: 'a' }, null)
    const b = store.create({ name: 'b' }, null)
    store.link(s1, a.id)
    store.link(s1, b.id)
    expect(store.links(a.id)).toEqual([])
    expect(store.links(b.id)).toEqual([s1])
    expect(() => store.link(s1, 'p_missing')).toThrow()
    store.remove(b.id)
    expect(store.projectOf(s1)).toBeNull()
    expect(store.linkState(s1)).toBeUndefined()
  })

  it('remembers a taken-out session or task, and just deletes a job or app link', () => {
    const { store, file } = make()
    const a = store.create({ name: 'a' }, null)
    const task: ItemRef = { kind: 'task', key: 'board/t1' }
    const job: ItemRef = { kind: 'job', key: 'neo/j1' }
    const app: ItemRef = { kind: 'app', key: 'shop' }
    for (const r of [s1, task, job, app]) store.link(r, a.id)
    for (const r of [s1, task, job, app]) store.link(r, null)
    expect(store.linkState(s1)).toBeNull()
    expect(store.linkState(task)).toBeNull()
    expect(store.linkState(job)).toBeUndefined()
    expect(store.linkState(app)).toBeUndefined()
    expect(store.projectOf(s1)).toBeNull()
    expect(store.links(a.id)).toEqual([])
    expect(new ProjectStore(file).linkState(s1)).toBeNull()
    store.link(s1, a.id)
    expect(store.linkState(s1)).toBe(a.id)
    store.dropItems([s1])
    expect(store.linkState(s1)).toBeUndefined()
  })

  it('remove deletes its links without leaving nulls', () => {
    const { store, file } = make()
    const a = store.create({ name: 'a' }, null)
    store.link(s1, a.id)
    store.link({ kind: 'task', key: 'b/1' }, a.id)
    store.remove(a.id)
    expect(store.linkState(s1)).toBeUndefined()
    expect(store.linkState({ kind: 'task', key: 'b/1' })).toBeUndefined()
    expect(new ProjectStore(file).list()).toEqual([])
  })

  it('renames a profile in session and job keys only', () => {
    const { store } = make()
    const a = store.create({ name: 'a' }, null)
    store.link(s1, a.id)
    store.link({ kind: 'job', key: 'neo/j' }, a.id)
    store.link({ kind: 'task', key: 'neo/t' }, a.id)
    store.link({ kind: 'session', key: 'neon/x' }, a.id)
    store.renameProfile('neo', 'leo')
    expect(store.projectOf({ kind: 'session', key: 'leo/s1' })).toBe(a.id)
    expect(store.projectOf({ kind: 'job', key: 'leo/j' })).toBe(a.id)
    expect(store.projectOf(s1)).toBeNull()
    expect(store.projectOf({ kind: 'task', key: 'neo/t' })).toBe(a.id)
    expect(store.projectOf({ kind: 'session', key: 'neon/x' })).toBe(a.id)
  })

  it('switching off deletes nothing, and the default is on', () => {
    const { store, file } = make()
    store.create({ name: 'a' }, null)
    store.setEnabled(false)
    const again = new ProjectStore(file)
    expect(again.enabled()).toBe(false)
    expect(again.list()).toHaveLength(1)
    expect(new ProjectStore(newFile()).enabled()).toBe(true)
  })

  it('emits changed on every change', () => {
    const { store } = make()
    let n = 0
    store.on('changed', () => n++)
    const a = store.create({ name: 'a' }, null)
    store.link(s1, a.id)
    store.setEnabled(false)
    expect(n).toBe(3)
  })

  it('keeps values it has no API for', () => {
    const file = newFile()
    file.write({ v: 1, foldersImported: true, proposals: [{ x: 1 }], extra: 'z' })
    const store = new ProjectStore(file)
    store.create({ name: 'a' }, null)
    expect(file.read<Record<string, unknown>>({})).toMatchObject({ foldersImported: true, proposals: [{ x: 1 }], extra: 'z' })
  })

  it('reads a broken projects value as empty and does not overwrite until a change', () => {
    const file = newFile()
    file.write({ v: 1, projects: 'broken', links: 5 })
    const store = new ProjectStore(file)
    expect(store.list()).toEqual([])
    expect(file.read<{ projects: unknown }>({ projects: null }).projects).toBe('broken')
    store.create({ name: 'a' }, null)
    expect(file.read<{ projects: unknown[] }>({ projects: [] }).projects).toHaveLength(1)
  })

  it('rev ignores color changes made through update', () => {
    const { store } = make()
    const p = store.create({ name: 'a' }, null)
    const q = store.update(p.id, { color: PROJECT_COLORS[1] })
    expect(projectRev(q)).toBe(projectRev(p))
  })

  it('renaming a profile to itself changes nothing', () => {
    const { store } = make()
    const a = store.create({ name: 'a' }, null)
    store.link(s1, a.id)
    let n = 0
    store.on('changed', () => n++)
    store.renameProfile('neo', 'neo')
    expect(store.projectOf(s1)).toBe(a.id)
    expect(n).toBe(0)
  })

  it('drops the links of a deleted profile, remembered nulls too, and no other', () => {
    const { store } = make()
    const a = store.create({ name: 'a' }, null)
    const job: ItemRef = { kind: 'job', key: 'neo/j' }
    const other: ItemRef = { kind: 'session', key: 'neon/x' }
    store.link(s1, null)
    store.link(job, a.id)
    store.link(other, a.id)
    store.dropProfile('neo')
    expect(store.linkState(s1)).toBeUndefined()
    expect(store.linkState(job)).toBeUndefined()
    expect(store.projectOf(other)).toBe(a.id)
  })

  it('loads a project with missing or invalid fields with defaults, and keeps its links', () => {
    const file = newFile()
    file.write({
      projects: [
        { id: 'p_1', slug: 'shop', name: 'Shop' },
        { id: 'p_2', name: 5, slug: '../x', color: 'red', description: null, folder: '/etc', board: 3, createdAt: 'x', updatedAt: 7, archived: 'yes' },
        { name: 'no id' },
        { id: 'p_1', name: 'twice' }
      ],
      links: { 'session:neo/s1': 'p_2' }
    })
    const store = new ProjectStore(file)
    const base = { color: PROJECT_COLORS[0], description: '', board: null, createdBy: null, archived: false }
    expect(store.list()).toEqual([
      { ...base, id: 'p_1', slug: 'shop', name: 'Shop', folder: 'shop', createdAt: 0, updatedAt: 0 },
      { ...base, id: 'p_2', slug: 'x', name: '../x', folder: 'x', createdAt: 7, updatedAt: 7 }
    ])
    expect(store.projectOf(s1)).toBe('p_2')
  })

  it('remembers what was deleted here, until it comes back; the oldest are forgotten', () => {
    const { store, file } = make()
    const a = store.create({ name: 'a' }, null)
    store.remove(a.id)
    const again = new ProjectStore(file)
    expect([again.wasDeleted(a.id), again.wasDeleted('p_other')]).toEqual([true, false])
    again.put(a)
    expect(new ProjectStore(file).wasDeleted(a.id)).toBe(false)
    const ids = Array.from({ length: DELETED_KEPT + 1 }, () => {
      const { id } = again.create({ name: 'x' }, null)
      again.remove(id)
      return id
    })
    expect([again.wasDeleted(ids[0]), again.wasDeleted(ids[1])]).toEqual([false, true])
  })

  it('removing an unknown project neither writes nor emits', () => {
    const { store, file } = make()
    const write = vi.spyOn(file, 'write')
    let n = 0
    store.on('changed', () => n++)
    store.remove('p_missing')
    expect(write).not.toHaveBeenCalled()
    expect(n).toBe(0)
  })

  it('a change that cannot be written is not in memory either', () => {
    const { store, file } = make()
    const a = store.create({ name: 'a' }, null)
    store.link(s1, a.id)
    let n = 0
    store.on('changed', () => n++)
    const refusesAll = () => {
      for (const change of [
        () => store.create({ name: 'b' }, null),
        () => store.update(a.id, { name: 'c' }),
        () => store.remove(a.id),
        () => store.link(s1, null),
        () => store.dropItems([s1]),
        () => store.renameProfile('neo', 'leo'),
        () => store.dropProfile('neo'),
        () => store.setEnabled(false)
      ])
        expect(change).toThrow()
      expect(store.list()).toEqual([a])
      expect(store.projectOf(s1)).toBe(a.id)
      expect(store.enabled()).toBe(true)
      expect(n).toBe(0)
    }
    const write = vi.spyOn(file, 'write').mockImplementation(() => {
      throw new Error('disk full')
    })
    refusesAll()
    write.mockRestore()
    // During a move the file is read-only and a write would silently do nothing.
    const thaw = freezeStateFiles([file.path])
    refusesAll()
    thaw()
  })
})

describe('invisible characters', () => {
  it('are not left at the end of a name that is cut', () => {
    const flag = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}'
    expect(storedName('x'.repeat(57) + '\u{1F468}\u200d\u{1F469}')).toBe('x'.repeat(57) + '\u{1F468}')
    for (let n = 45; n < 61; n++) expect(storedName(storedName('x'.repeat(n) + flag))).toBe(storedName('x'.repeat(n) + flag))
  })

  it('are in no stored name and description', () => {
    const { store } = make()
    const p = store.create({ name: 'Web\u200bshop', description: 'a\u202eb\r\n\tc' }, null)
    expect(p).toMatchObject({ name: 'Webshop', description: 'ab\n\tc' })
    expect(store.update(p.id, { name: '\u2066B\u2069' }).name).toBe('B')
    expect(() => store.update(p.id, { name: '\u200b' })).toThrow('projects.nameInvalid')
    store.put({ ...p, id: 'p_other', slug: 'other', folder: 'other', name: '\u200b', description: '\u0007x' })
    expect(store.get('p_other')).toMatchObject({ name: 'other', description: 'x' })
    const proposal = { id: 'pp_1', profile: 'neo', session: null, color: PROJECT_COLORS[0], items: [], docs: [], status: 'waiting' as const, at: 1 }
    store.propose({ ...proposal, name: 'A\u200b', description: '\u0000y' })
    expect(store.proposals()).toMatchObject([{ name: 'A', description: 'y' }])
    expect(() => store.propose({ ...proposal, id: 'pp_2', name: '\u200b', description: '' })).toThrow('projects.nameInvalid')
  })
})
