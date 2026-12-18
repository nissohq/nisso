// @vitest-environment node
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ProjectStore } from '../projects/store'
import { StateFile } from '../state-file'
import { AppsService, publishRoots } from './service'
import { createDesktopInstaller, type DesktopInstaller } from './desktop'
import { LEGACY_IDENTITY, type Identity } from '../../shared/identity'
import { snapshotTree } from '../engine/fixtures'
import { IDENTITY } from '../../shared/identity'
import { APP_PORTS } from '../../shared/coexist'

let tmp: string
const noDesktop = (over: Partial<DesktopInstaller> = {}): DesktopInstaller => ({ appsDir: '', find: () => null, isInstalled: () => false, legacySlugs: () => [], install: vi.fn(async () => ''), uninstall: vi.fn(async () => false), reveal: () => false, ...over })
beforeEach(() => { tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'apps-svc-'))) })
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }))

it('publishes from the profile folder, serves it on loopback and opens a window on that url', async () => {
  const home = path.join(tmp, 'hh')
  const site = path.join(home, 'profiles/seo/site')
  fs.mkdirSync(site, { recursive: true })
  fs.writeFileSync(path.join(site, 'index.html'), '<h1>x</h1>')
  const win = { loadURL: vi.fn(), isDestroyed: () => false, isMinimized: () => false, restore: vi.fn(), show: vi.fn(), focus: vi.fn(), setTitle: vi.fn(), on: vi.fn(), webContents: { setWindowOpenHandler: vi.fn(), on: vi.fn() } }
  const svc = new AppsService({ dir: path.join(tmp, 'pa'), file: new StateFile(path.join(tmp, 'a.json')), engineHome: home, port0: true, createWindow: () => win, openExternal: vi.fn(), inbox: { upsertExternal: vi.fn(() => true) }, desktop: noDesktop() })
  await svc.start()
  try {
    const { app } = await svc.publish({ profile: 'seo', path: 'site', title: 'Test' })
    const url = svc.urlFor(app.slug)!
    expect(await (await fetch(url)).text()).toBe('<h1>x</h1>')
    expect(svc.openUrl(`${IDENTITY.scheme}://apps/test`)).toBe(true)
    expect(win.loadURL).toHaveBeenCalledWith(url)
    svc.store.remove(app.slug)
    await vi.waitFor(async () => expect((await fetch(url)).status).toBe(404))
  } finally {
    await svc.stop()
  }
})

it('publish roots: profile folder, scratch, documents; default has its own workspace', () => {
  expect(publishRoots('seo', '/h')[0]).toBe('/h/profiles/seo')
  expect(publishRoots('default', '/h')[0]).toBe('/h/workspace')
  expect(publishRoots('seo', '/h')).toContain('/h/cache/scratch')
})

it('publish roots include every document root', () => {
  expect(publishRoots('seo', '/h', ['/a/DEV', '/a/Docs']).slice(-2)).toEqual(['/a/DEV', '/a/Docs'])
})

async function botSetup(capture?: (u: string) => Promise<Buffer | null>) {
  const home = path.join(tmp, 'hh')
  for (const p of ['seo', 'dev']) {
    fs.mkdirSync(path.join(home, 'profiles', p, 'site'), { recursive: true })
    fs.writeFileSync(path.join(home, 'profiles', p, 'site/index.html'), p)
  }
  const win = { loadURL: vi.fn(), isDestroyed: () => false, isMinimized: () => false, restore: vi.fn(), show: vi.fn(), focus: vi.fn(), setTitle: vi.fn(), on: vi.fn(), webContents: { setWindowOpenHandler: vi.fn(), on: vi.fn() } }
  const inbox = { upsertExternal: vi.fn(() => true) }
  const svc = new AppsService({ dir: path.join(tmp, 'pa'), file: new StateFile(path.join(tmp, 'a.json')), engineHome: home, port0: true, createWindow: () => win, openExternal: vi.fn(), inbox, capture, desktop: noDesktop() })
  await svc.start()
  return { svc, inbox }
}

it('publishApp creates the inbox info item (app kind) and returns the local url', async () => {
  const { svc, inbox } = await botSetup()
  try {
    const r = await svc.publishApp('seo', { path: 'site', title: 'Report', note: 'first' })
    expect(r).toMatchObject({ slug: 'report', version: 1 })
    expect(r.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/apps\/report\/$/)
    expect(inbox.upsertExternal).toHaveBeenCalledWith(expect.objectContaining({ key: 'app:report:v1', kind: 'app', who: 'seo', title: 'Report', summary: 'first', app: { slug: 'report', title: 'Report', version: 1 } }))
  } finally {
    await svc.stop()
  }
})

it('an app with a service reads it through its own address; each version has its own', async () => {
  const { svc } = await botSetup()
  const service = http.createServer((_req, res) => res.end('fresh'))
  await new Promise<void>((r) => service.listen(0, '127.0.0.1', () => r()))
  const { port } = service.address() as { port: number }
  try {
    const { url } = await svc.publishApp('seo', { path: 'site', title: 'Report', service: port })
    expect(await (await fetch(`${url}_live/data`)).text()).toBe('fresh')
    await svc.publishApp('seo', { path: 'site', title: 'Report' })
    expect((await fetch(`${url}_live/data`)).status).toBe(404)
    expect(await (await fetch(`${url}v1/_live/data`)).text()).toBe('fresh')
  } finally {
    service.close()
    await svc.stop()
  }
})

it("refuses a port that is no service of the bot's, the app's own ones first of all", async () => {
  const { svc } = await botSetup()
  try {
    for (const service of [80, 70000, 1.5, APP_PORTS.mcp, APP_PORTS.mobile, APP_PORTS.apps]) await expect(svc.publishApp('seo', { path: 'site', title: 'Report', service })).rejects.toThrow(/apps\.badPort/)
    expect(svc.listApps('seo')).toEqual([])
  } finally {
    await svc.stop()
  }
})

it('a bot sees and unpublishes only its own apps', async () => {
  const { svc } = await botSetup()
  try {
    await svc.publishApp('seo', { path: 'site', title: 'Report', slug: 'r' })
    await svc.publishApp('dev', { path: 'site', title: 'Report', slug: 'r' })
    expect(svc.listApps('seo').map((a) => a.slug)).toEqual(['r'])
    expect(svc.listApps('dev').map((a) => a.slug)).toEqual(['r-2'])
    await expect(svc.unpublishApp('dev', 'r')).rejects.toThrow(/apps\.notYours/)
    await svc.unpublishApp('dev', 'r-2')
    expect(svc.listApps('dev')).toEqual([])
    expect(svc.listApps('seo')).toHaveLength(1)
  } finally {
    await svc.stop()
  }
})

it('an app stays in its project through a rename and a new version, and leaves it when it is deleted', async () => {
  const { svc } = await botSetup()
  const projects = new ProjectStore(new StateFile(path.join(tmp, 'projects.json')))
  const { id } = projects.create({ name: 'A' }, null)
  svc.on('removed', (slug: string) => projects.dropItems([{ kind: 'app', key: slug }]))
  const inProject = () => projects.links(id).map((r) => r.key)
  try {
    for (const slug of ['mine', 'theirs']) {
      await svc.publishApp('seo', { path: 'site', title: 'Report', slug })
      projects.link({ kind: 'app', key: slug }, id)
    }
    svc.store.rename('mine', 'Other')
    await svc.publishApp('seo', { path: 'site', title: 'Other', slug: 'mine' })
    expect(inProject()).toEqual(['mine', 'theirs'])
    await svc.removeApp('mine')
    expect(inProject()).toEqual(['theirs'])
    await svc.unpublishApp('seo', 'theirs')
    expect(inProject()).toEqual([])
  } finally {
    await svc.stop()
  }
})

it('the legacy profile-less url cannot publish', async () => {
  const { svc } = await botSetup()
  try {
    await expect(svc.publishApp('unknown', { path: 'site', title: 'x' })).rejects.toThrow(/apps\.unknownBot/)
  } finally {
    await svc.stop()
  }
})

it('the thumbnail lands next to the version in the background and a failing capture does not fail the publish', async () => {
  const png = Buffer.from([1, 2, 3])
  const { svc } = await botSetup(async () => png)
  try {
    const r = await svc.publishApp('seo', { path: 'site', title: 'Report' })
    const f = svc.store.thumbnailPath(r.slug, 1)
    await svc.settled()
    expect(fs.existsSync(f)).toBe(true)
    expect(fs.readFileSync(f)).toEqual(png)
  } finally {
    await svc.stop()
  }
  const { svc: s2 } = await botSetup(async () => { throw new Error('boom') })
  try {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await expect(s2.publishApp('seo', { path: 'site', title: 'Report' })).resolves.toHaveProperty('slug')
    await s2.settled()
  } finally {
    await s2.stop()
  }
})

it('installDesktop uses icon.png of the current version, else the thumbnail, else none; remove and unpublish take the bundle down', async () => {
  const desktop = noDesktop()
  const home = path.join(tmp, 'hh')
  fs.mkdirSync(path.join(home, 'profiles/seo/site'), { recursive: true })
  fs.writeFileSync(path.join(home, 'profiles/seo/site/index.html'), 'x')
  const win = { loadURL: vi.fn(), isDestroyed: () => false, isMinimized: () => false, restore: vi.fn(), show: vi.fn(), focus: vi.fn(), setTitle: vi.fn(), on: vi.fn(), webContents: { setWindowOpenHandler: vi.fn(), on: vi.fn() } }
  const svc = new AppsService({ dir: path.join(tmp, 'pa'), file: new StateFile(path.join(tmp, 'a.json')), engineHome: home, port0: true, createWindow: () => win, openExternal: vi.fn(), inbox: { upsertExternal: vi.fn(() => true) }, desktop })
  await svc.start()
  try {
    const { slug } = await svc.publishApp('seo', { path: 'site', title: 'Report' })
    await svc.installDesktop(slug)
    expect(desktop.install).toHaveBeenLastCalledWith({ slug: 'report', title: 'Report' }, null)
    fs.writeFileSync(svc.store.thumbnailPath(slug, 1), 'png')
    await svc.installDesktop(slug)
    expect(desktop.install).toHaveBeenLastCalledWith({ slug: 'report', title: 'Report' }, svc.store.thumbnailPath(slug, 1))
    fs.writeFileSync(path.join(svc.store.versionDir(slug, 1), 'icon.png'), 'png')
    await svc.installDesktop(slug)
    expect(desktop.install).toHaveBeenLastCalledWith({ slug: 'report', title: 'Report' }, path.join(svc.store.versionDir(slug, 1), 'icon.png'))
    expect(() => svc.revealDesktop(slug)).toThrow(/apps\.desktopNotInstalled/)
    await svc.removeApp(slug)
    expect(desktop.uninstall).toHaveBeenCalledWith('report')
    await expect(svc.installDesktop(slug)).rejects.toThrow(/apps\.gone/)
    const again = await svc.publishApp('seo', { path: 'site', title: 'Report' })
    await svc.unpublishApp('seo', again.slug)
    expect(desktop.uninstall).toHaveBeenCalledTimes(2)
  } finally {
    await svc.stop()
  }
})

it('views: newest first, with thumbnail data url and install state', async () => {
  const { svc } = await botSetup()
  try {
    const a = await svc.publishApp('seo', { path: 'site', title: 'First', slug: 'first' })
    await new Promise((r) => setTimeout(r, 1100))
    await svc.publishApp('dev', { path: 'site', title: 'Second', slug: 'second' })
    fs.writeFileSync(svc.store.thumbnailPath(a.slug, 1), Buffer.from([1, 2, 3]))
    const v = await svc.views()
    expect(v.map((x) => x.slug)).toEqual(['second', 'first'])
    expect(v[1].thumbnail).toBe('data:image/png;base64,AQID')
    expect(v[0].thumbnail).toBeNull()
    expect(v[0]).toMatchObject({ installed: false, profile: 'dev' })
    expect(v[0].url).toMatch(/\/apps\/second\/$/)
  } finally {
    await svc.stop()
  }
})

it('a busy fixed port is an error state (logged, not random) and retry recovers', async () => {
  const { startAppsServer } = await import('./server')
  const blocker = await startAppsServer({ resolve: () => null, port0: true })
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  const win = { loadURL: vi.fn(), isDestroyed: () => false, isMinimized: () => false, restore: vi.fn(), show: vi.fn(), focus: vi.fn(), setTitle: vi.fn(), on: vi.fn(), webContents: { setWindowOpenHandler: vi.fn(), on: vi.fn() } }
  const svc = new AppsService({ dir: path.join(tmp, 'pa'), file: new StateFile(path.join(tmp, 'a.json')), engineHome: tmp, port: blocker.port, createWindow: () => win, openExternal: vi.fn(), inbox: { upsertExternal: vi.fn(() => true) }, desktop: noDesktop() })
  await svc.start()
  expect(svc.serverStatus().error).toBe(`⟦apps.portBusy⟧{"port":${blocker.port}}`)
  expect(svc.urlFor('x')).toBeNull()
  expect(warn).toHaveBeenCalled()
  await blocker.stop()
  await svc.retryServer()
  try {
    expect(svc.serverStatus().error).toBeNull()
    expect(svc.urlFor('x')).toContain(`:${blocker.port}/`)
  } finally {
    await svc.stop()
  }
})

it('relaunchers rewrites only legacy launchers', async () => {
  const RENAMED: Identity = {
    ...LEGACY_IDENTITY,
    name: 'otherapp',
    productName: 'Otherapp',
    appId: 'app.otherapp.desktop',
    scheme: 'otherapp',
    legacySchemes: ['old-app'],
    publishedPrefix: 'app.otherapp.desktop.published.',
    legacyPublishedPrefixes: [LEGACY_IDENTITY.publishedPrefix]
  }
  const appsDir = path.join(tmp, 'Applications')
  const run = async () => ({ code: 0, stdout: '' })
  const trash = async (p: string) => fs.rmSync(p, { recursive: true, force: true })
  const desk = (identity: Identity) => createDesktopInstaller({ appsDir, defaultIcon: null, run, trash, reveal: vi.fn(), identity })
  const home = path.join(tmp, 'hh')
  fs.mkdirSync(path.join(home, 'profiles/seo/site'), { recursive: true })
  fs.writeFileSync(path.join(home, 'profiles/seo/site/index.html'), 'x')
  const win = { loadURL: vi.fn(), isDestroyed: () => false, isMinimized: () => false, restore: vi.fn(), show: vi.fn(), focus: vi.fn(), setTitle: vi.fn(), on: vi.fn(), webContents: { setWindowOpenHandler: vi.fn(), on: vi.fn() } }
  const svc = new AppsService({ dir: path.join(tmp, 'pa'), file: new StateFile(path.join(tmp, 'a.json')), engineHome: home, port0: true, createWindow: () => win, openExternal: vi.fn(), inbox: { upsertExternal: vi.fn(() => true) }, desktop: desk(RENAMED) })
  await svc.start()
  try {
    await svc.publishApp('seo', { path: 'site', title: 'Old', slug: 'old' })
    await svc.publishApp('seo', { path: 'site', title: 'New', slug: 'fresh' })
    await desk(LEGACY_IDENTITY).install({ slug: 'old', title: 'Old' }, null)
    const fresh = await desk(RENAMED).install({ slug: 'fresh', title: 'New' }, null)
    const before = snapshotTree(fresh)
    expect(svc.legacyLaunchers()).toBe(1)
    expect(await svc.relaunchers()).toEqual({ rewritten: 1 })
    const old = desk(RENAMED).find('old')!
    expect(fs.readFileSync(path.join(old, 'Contents/MacOS/launcher'), 'utf8')).toBe('#!/bin/bash\nexec /usr/bin/open "otherapp://apps/old"\n')
    expect(fs.readFileSync(path.join(old, 'Contents/Info.plist'), 'utf8')).toContain('<string>app.otherapp.desktop.published.old</string>')
    expect(snapshotTree(fresh)).toEqual(before)
    expect(svc.legacyLaunchers()).toBe(0)
    expect(await svc.relaunchers()).toEqual({ rewritten: 0 })
    // A legacy bundle whose app is gone cannot be rebuilt: it does not keep the row visible.
    await desk(LEGACY_IDENTITY).install({ slug: 'orphan', title: 'Orphan' }, null)
    expect(svc.legacyLaunchers()).toBe(0)
  } finally {
    await svc.stop()
  }
})
