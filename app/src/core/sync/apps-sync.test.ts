// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PublishedAppsStore } from '../../main/apps/store'
import { ProjectStore } from '../../main/projects/store'
import { StateFile } from '../../main/state-file'
import { localApps } from './app-side'
import { appsSync, readRecord } from './apps-sync'
import { HubUnreachable } from './client'
import { localTree, type Tree } from './tree'

const dirs: string[] = []
const tmp = (): string => {
  const d = fs.mkdtempSync(join(tmpdir(), 'nisso-apps-'))
  dirs.push(d)
  return d
}
afterEach(() => dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })))

let clock = 1000
function machine(name: string) {
  const d = tmp()
  const root = join(d, 'published-apps')
  fs.mkdirSync(root)
  const work = join(d, 'work')
  const store = new PublishedAppsStore({ root, file: new StateFile(join(d, 'published-apps.json')), roots: () => [work], now: () => ++clock })
  const projects = new ProjectStore(new StateFile(join(d, 'projects.json')), {})
  const side = localApps({ apps: { store, removeApp: (s: string) => store.remove(s) }, projects })
  const tree = localTree({ machine: name, root: () => root, cacheFile: join(d, 'c.json'), trash: async () => undefined, all: true, now: () => Date.now() + 60_000, limits: { keepFree: 0 } })
  return {
    store, projects, side, tree, work,
    async publish(text: string, slug = 'report', profile = 'default') {
      fs.rmSync(work, { recursive: true, force: true })
      fs.mkdirSync(join(work, 'x/js'), { recursive: true })
      fs.writeFileSync(join(work, 'x/index.html'), text)
      fs.writeFileSync(join(work, 'x/js/a.js'), `// ${text}`)
      return store.publish({ profile, path: 'x', title: 'Report', slug })
    },
    page: (slug: string, n: number) => fs.readFileSync(join(store.versionDir(slug, n), 'index.html'), 'utf8'),
    versions: (slug: string) => store.get(slug)?.versions.map((v) => v.n)
  }
}
function pair() {
  const mac = machine('mac')
  const vps = machine('vps')
  const stateFile = join(tmp(), 'apps-state.json')
  return { mac, vps, stateFile, pass: () => appsSync({ stateFile, id: 'mac|vps', mac, vps, log: () => undefined }).pass() }
}

describe('published apps on two machines', () => {
  it('an app and its new versions go over both ways; a removal too', async () => {
    const t = pair()
    await t.mac.publish('one')
    expect(await t.pass()).toMatchObject({ copied: 1 })
    expect(t.vps.page('report', 1)).toBe('one')
    expect(t.vps.store.get('report')).toEqual(t.mac.store.get('report'))
    await t.vps.publish('two')
    await t.pass()
    expect(t.mac.page('report', 2)).toBe('two')
    expect(t.mac.store.get('report')?.currentVersion).toBe(2)
    expect(await t.pass()).toMatchObject({ copied: 0, removed: 0 })
    t.mac.store.setCurrent('report', 1)
    await t.pass()
    expect(t.vps.store.get('report')?.currentVersion).toBe(1)
    await t.vps.store.remove('report')
    expect(await t.pass()).toMatchObject({ removed: 1 })
    expect(t.mac.store.list()).toEqual([])
  })

  it('a new version made on both: both stay, the newest is current', async () => {
    const t = pair()
    await t.mac.publish('one')
    await t.pass()
    await t.mac.publish('mac')
    await t.vps.publish('vps')
    await t.pass()
    for (const s of [t.mac, t.vps]) {
      expect(s.versions('report')).toEqual([1, 2, 3])
      expect(s.page('report', 2)).toBe('mac')
      expect(s.page('report', 3)).toBe('vps')
      expect(s.store.get('report')?.currentVersion).toBe(3)
    }
  })

  it('renamed on one machine while the other got a version: both changes stay', async () => {
    const t = pair()
    await t.mac.publish('one')
    await t.pass()
    t.mac.store.rename('report', 'Monthly report')
    await t.vps.publish('two')
    await t.pass()
    expect(t.vps.store.get('report')).toMatchObject({ title: 'Monthly report', currentVersion: 2 })
    expect(t.mac.store.get('report')).toEqual(t.vps.store.get('report'))
  })

  it('removed on one, a new version on the other: it stays', async () => {
    const t = pair()
    await t.mac.publish('one')
    await t.pass()
    await t.mac.store.remove('report')
    await t.vps.publish('two')
    await t.pass()
    expect(t.mac.versions('report')).toEqual([1, 2])
  })

  it('two apps of two bots under one address both stay', async () => {
    const t = pair()
    await t.mac.publish('mac')
    await t.vps.publish('vps', 'report', 'scout')
    await t.pass()
    await t.pass()
    expect(t.mac.page('report', 1)).toBe('mac')
    expect(t.mac.page('report-2', 1)).toBe('vps')
    expect(t.vps.page('report', 1)).toBe('mac')
  })

  it('more than ten versions: the oldest go on both, once', async () => {
    const t = pair()
    for (let i = 0; i < 9; i++) await t.mac.publish(`m${i}`)
    await t.pass()
    await t.mac.publish('m9')
    await t.vps.publish('v9')
    await t.pass()
    expect(t.mac.versions('report')).toHaveLength(10)
    expect(t.vps.store.get('report')).toEqual(t.mac.store.get('report'))
    expect(fs.existsSync(t.vps.store.versionDir('report', 1))).toBe(false)
    expect(await t.pass()).toMatchObject({ copied: 0 })
  })

  it("its project goes with it, once the project itself is there", async () => {
    const t = pair()
    const p = t.mac.projects.create({ name: 'HK' } as never, null)
    await t.mac.publish('one')
    t.mac.projects.link({ kind: 'app', key: 'report' }, p.id)
    await t.pass()
    expect(t.vps.store.list()).toEqual([])
    t.vps.projects.put(p)
    await t.pass()
    expect(t.vps.projects.projectOf({ kind: 'app', key: 'report' })).toBe(p.id)
    t.vps.projects.link({ kind: 'app', key: 'report' }, null)
    await t.pass()
    expect(t.mac.projects.projectOf({ kind: 'app', key: 'report' })).toBeNull()
  })

  it('taken away and published again under the same address: the new one stays, the old one goes', async () => {
    const t = pair()
    await t.mac.publish('old')
    await t.pass()
    await t.mac.store.remove('report')
    await t.mac.publish('new')
    await t.pass()
    await t.pass()
    for (const s of [t.mac, t.vps]) {
      expect(s.versions('report')).toEqual([1])
      expect(s.page('report', 1)).toBe('new')
    }
  })

  it('a machine that lost its list gets the apps back; nothing is taken away on the other', async () => {
    const t = pair()
    await t.mac.publish('a', 'one')
    await t.mac.publish('b', 'two')
    await t.pass()
    const lost = machine('vps')
    const pass = () => appsSync({ stateFile: t.stateFile, id: 'mac|vps', mac: t.mac, vps: lost, log: () => undefined }).pass()
    expect(await pass()).toMatchObject({ copied: 2, removed: 0 })
    expect(t.mac.store.list()).toHaveLength(2)
    expect(lost.page('two', 1)).toBe('b')
  })

  it('what a cut-off copy left does not stand in the way', async () => {
    const t = pair()
    await t.mac.publish('first')
    let n = 0
    const cut = { ...t.vps, tree: { ...t.vps.tree, write: async (...a: Parameters<Tree['write']>) => (n++ ? Promise.reject(new HubUnreachable('cut')) : t.vps.tree.write(...a)) } }
    await expect(appsSync({ stateFile: t.stateFile, id: 'mac|vps', mac: t.mac, vps: cut, log: () => undefined }).pass()).rejects.toThrow()
    await t.mac.store.remove('report')
    await t.mac.publish('second')
    await t.pass()
    expect(t.vps.page('report', 1)).toBe('second')
  })

  it('one app that cannot go over holds up no other, and its files are sent once', async () => {
    const t = pair()
    await t.mac.publish('x', 'aaa')
    await t.mac.publish('y', 'bbb')
    const p = t.mac.projects.create({ name: 'P' } as Parameters<typeof t.mac.projects.create>[0], null)
    t.mac.projects.link({ kind: 'app', key: 'aaa' }, p.id)
    expect((await t.pass()).copied).toBe(2)
    expect(t.vps.versions('bbb')).toEqual([1])
    expect((await t.pass()).copied).toBe(0)
  })

  it('node_modules of an app goes over with it', async () => {
    const t = pair()
    await t.mac.publish('x')
    const lib = join(t.mac.work, 'x/node_modules/lib')
    fs.mkdirSync(lib, { recursive: true })
    fs.writeFileSync(join(lib, 'i.js'), '1')
    await t.mac.store.publish({ profile: 'default', path: 'x', title: 'Report', slug: 'nm' })
    await t.pass()
    expect(t.vps.versions('nm')).toEqual([1])
  })

  it('the live data of a page stays on the machine it was published on', async () => {
    const t = pair()
    await t.mac.publish('x')
    await t.mac.store.publish({ profile: 'default', path: 'x', title: 'Report', slug: 'live', service: 8791 })
    await t.pass()
    expect(t.vps.store.get('live')?.versions[0]).toMatchObject({ service: 8791, away: true })
    t.vps.store.rename('live', 'Renamed there')
    await t.pass()
    expect(t.mac.store.get('live')).toMatchObject({ title: 'Renamed there', versions: [{ service: 8791 }] })
    expect(t.mac.store.get('live')?.versions[0].away).toBeUndefined()
    // One of this app's own ports is no service.
    const rec = { app: { ...t.mac.store.get('live')!, versions: [{ ...t.mac.store.get('live')!.versions[0], service: 80 }] }, project: null }
    expect(readRecord(rec)).toBeNull()
  })

  it('a record that is not one is refused', () => {
    const v = { n: 1, createdAt: 1, note: '', size: 1, files: 1 }
    const app = { slug: 'a', title: 'A', profile: 'default', createdAt: 1, updatedAt: 1, currentVersion: 1, versions: [v] }
    expect(readRecord({ app, project: null })).toEqual({ app, project: null })
    for (const bad of [{ slug: '../a' }, { currentVersion: 2 }, { versions: [v, v] }, { versions: [{ ...v, n: '1/..' }] }, { title: '' }]) expect(readRecord({ app: { ...app, ...bad }, project: null })).toBeNull()
  })
})
