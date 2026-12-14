// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { bundleName, createDesktopInstaller, infoPlist, launcherScript, type Run } from './desktop'
import { LEGACY_IDENTITY, type Identity } from '../../shared/identity'
import { IDENTITY } from '../../shared/identity'

let tmp: string
let apps: string
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'apps-desk-')))
  apps = path.join(tmp, 'Applications')
})
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }))

/** A fake sips/iconutil that records calls and writes the output iconutil is asked for. */
function fakeRun(over: Partial<Record<string, number>> = {}) {
  const calls: string[][] = []
  const run: Run = async (cmd, args) => {
    calls.push([cmd, ...args])
    const tool = path.basename(cmd)
    if ((over[tool] ?? 0) !== 0) return { code: over[tool]!, stdout: '' }
    if (tool === 'sips' && args[0] === '-g') return { code: 0, stdout: 'pixelWidth: 480\n  pixelHeight: 300\n' }
    if (tool === 'sips' && args.includes('--out')) fs.writeFileSync(args[args.indexOf('--out') + 1], 'png')
    if (tool === 'iconutil') fs.writeFileSync(args[args.indexOf('-o') + 1], 'ICNS')
    return { code: 0, stdout: '' }
  }
  return { run, calls }
}
function mk(run: Run = fakeRun().run) {
  const trash = vi.fn(async (p: string) => { fs.rmSync(p, { recursive: true, force: true }) })
  const reveal = vi.fn()
  const defaultIcon = path.join(tmp, 'default.icns')
  fs.writeFileSync(defaultIcon, 'DEFAULT')
  return { d: createDesktopInstaller({ appsDir: apps, defaultIcon, run, trash, reveal }), trash, reveal }
}
const png = () => { const p = path.join(tmp, 'icon.png'); fs.writeFileSync(p, 'x'); return p }

describe('bundle pieces', () => {
  it('Info.plist carries identifier, display name, executable, icon, slug marker', () => {
    const p = infoPlist('report', 'Rates <1> & "x"')
    expect(p).toContain(`<key>CFBundleIdentifier</key><string>${LEGACY_IDENTITY.publishedPrefix}report</string>`)
    expect(p).toContain('<key>CFBundleDisplayName</key><string>Rates &lt;1&gt; &amp; &quot;x&quot;</string>')
    expect(p).toContain('<key>CFBundleExecutable</key><string>launcher</string>')
    expect(p).toContain('<key>CFBundleIconFile</key><string>icon</string>')
    expect(p).toContain('<key>CFBundlePackageType</key><string>APPL</string>')
    expect(p).toContain('<key>HermesPublishedAppSlug</key><string>report</string>')
  })

  it('launcher just opens the app url', () => {
    expect(launcherScript('report')).toBe(`#!/bin/bash\nexec /usr/bin/open "${IDENTITY.scheme}://apps/report"\n`)
  })

  it('bundleName strips separators and dots', () => {
    expect(bundleName('A/B: c')).toBe('A B c')
    expect(bundleName('../x')).toBe('x')
    expect(bundleName('   ')).toBe(IDENTITY.productName)
    expect(bundleName('x'.repeat(100))).toHaveLength(60)
  })
})

describe('install', () => {
  it('writes the bundle structure with an executable launcher and a generated icon', async () => {
    const { run, calls } = fakeRun()
    const { d } = mk(run)
    const dest = await d.install({ slug: 'report', title: 'Report' }, png())
    expect(dest).toBe(path.join(apps, 'Report.app'))
    expect(fs.readFileSync(path.join(dest, 'Contents/Info.plist'), 'utf8')).toContain('published.report')
    const launcher = path.join(dest, 'Contents/MacOS/launcher')
    expect(fs.readFileSync(launcher, 'utf8')).toContain(`${IDENTITY.scheme}://apps/report`)
    expect(fs.statSync(launcher).mode & 0o111).toBeTruthy()
    expect(fs.readFileSync(path.join(dest, 'Contents/Resources/icon.icns'), 'utf8')).toBe('ICNS')
    expect(calls.some((c) => c[0].endsWith('iconutil'))).toBe(true)
    expect(calls.filter((c) => c[0].endsWith('sips') && c.includes('--out'))).toHaveLength(10)
    expect(d.isInstalled('report')).toBe(true)
    expect(fs.readdirSync(apps)).toEqual(['Report.app'])
  })

  it('without sips/iconutil (or without a source) the default the engine icon is used', async () => {
    const { d } = mk(fakeRun({ sips: 1 }).run)
    const dest = await d.install({ slug: 'a', title: 'A' }, png())
    expect(fs.readFileSync(path.join(dest, 'Contents/Resources/icon.icns'), 'utf8')).toBe('DEFAULT')
    const { d: d2 } = mk()
    const dest2 = await d2.install({ slug: 'b', title: 'B' }, null)
    expect(fs.readFileSync(path.join(dest2, 'Contents/Resources/icon.icns'), 'utf8')).toBe('DEFAULT')
  })

  it('leaves no temp icon folder behind', async () => {
    const { d } = mk()
    await d.install({ slug: 'a', title: 'A' }, png())
    expect(fs.readdirSync(apps).filter((n) => n.startsWith('.'))).toEqual([])
  })

  it('a title clash with another app gets the slug in the name, never overwrites it', async () => {
    const { d } = mk()
    await d.install({ slug: 'report', title: 'Report' }, null)
    const b = await d.install({ slug: 'report-2', title: 'Report' }, null)
    expect(b).toBe(path.join(apps, 'Report (report-2).app'))
    expect(d.find('report')).toBe(path.join(apps, 'Report.app'))
  })

  it('reinstalling refreshes the same bundle (old one to the Trash)', async () => {
    const { d, trash } = mk()
    await d.install({ slug: 'report', title: 'Report' }, null)
    await d.install({ slug: 'report', title: 'Report new' }, null)
    expect(trash).toHaveBeenCalledWith(path.join(apps, 'Report.app'))
    expect(d.isInstalled('report')).toBe(true)
  })

  it('never touches a foreign .app in the folder', async () => {
    fs.mkdirSync(path.join(apps, 'Other.app/Contents'), { recursive: true })
    fs.writeFileSync(path.join(apps, 'Other.app/Contents/Info.plist'), 'plain')
    const { d } = mk()
    expect(d.isInstalled('report')).toBe(false)
    expect(await d.uninstall('report')).toBe(false)
    expect(fs.existsSync(path.join(apps, 'Other.app'))).toBe(true)
  })
})

describe('uninstall and reveal', () => {
  it('uninstall moves the bundle to the Trash', async () => {
    const { d, trash } = mk()
    const dest = await d.install({ slug: 'report', title: 'Report' }, null)
    expect(await d.uninstall('report')).toBe(true)
    expect(trash).toHaveBeenCalledWith(dest)
    expect(d.isInstalled('report')).toBe(false)
  })

  it('reveal shows the bundle in Finder, false when missing', async () => {
    const { d, reveal } = mk()
    expect(d.reveal('report')).toBe(false)
    const dest = await d.install({ slug: 'report', title: 'Report' }, null)
    expect(d.reveal('report')).toBe(true)
    expect(reveal).toHaveBeenCalledWith(dest)
  })

  it('a missing applications folder is simply "not installed"', () => {
    expect(mk().d.isInstalled('x')).toBe(false)
  })
})

describe('legacy launchers (29: after a rename)', () => {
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
  const mkWith = (identity: Identity) => {
    const trash = vi.fn(async (p: string) => { fs.rmSync(p, { recursive: true, force: true }) })
    return { d: createDesktopInstaller({ appsDir: apps, defaultIcon: null, run: fakeRun().run, trash, reveal: vi.fn(), identity }), trash }
  }

  it('a renamed identity writes its own prefix and scheme', async () => {
    const { d } = mkWith(RENAMED)
    const dest = await d.install({ slug: 'report', title: 'Report' }, null)
    expect(fs.readFileSync(path.join(dest, 'Contents/Info.plist'), 'utf8')).toContain('<string>app.otherapp.desktop.published.report</string>')
    expect(fs.readFileSync(path.join(dest, 'Contents/MacOS/launcher'), 'utf8')).toBe('#!/bin/bash\nexec /usr/bin/open "otherapp://apps/report"\n')
    expect(d.legacySlugs()).toEqual([])
  })

  it('finds legacy bundles', async () => {
    const legacyDest = await mkWith(LEGACY_IDENTITY).d.install({ slug: 'report', title: 'Report' }, null)
    const { d, trash } = mkWith(RENAMED)
    expect(d.find('report')).toBe(legacyDest)
    expect(d.isInstalled('report')).toBe(true)
    expect(d.legacySlugs()).toEqual(['report'])
    expect(await d.uninstall('report')).toBe(true)
    expect(trash).toHaveBeenCalledWith(legacyDest)
    expect(d.isInstalled('report')).toBe(false)
  })

  it('a new-prefix bundle whose launcher still opens the old scheme is legacy too', async () => {
    const dest = await mkWith(RENAMED).d.install({ slug: 'a', title: 'A' }, null)
    fs.writeFileSync(path.join(dest, 'Contents/MacOS/launcher'), '#!/bin/bash\nexec /usr/bin/open "old-app://apps/a"\n')
    expect(mkWith(RENAMED).d.legacySlugs()).toEqual(['a'])
  })

  it('with the legacy identity nothing is legacy (no row for today)', async () => {
    const { d } = mkWith(LEGACY_IDENTITY)
    await d.install({ slug: 'report', title: 'Report' }, null)
    expect(d.legacySlugs()).toEqual([])
    expect(mk().d.legacySlugs()).toEqual([])
  })

  it('a foreign bundle with a lookalike id is never ours', () => {
    fs.mkdirSync(path.join(apps, 'X.app/Contents'), { recursive: true })
    fs.writeFileSync(path.join(apps, 'X.app/Contents/Info.plist'), '<key>CFBundleIdentifier</key><string>com.other.app</string>')
    expect(mkWith(RENAMED).d.legacySlugs()).toEqual([])
  })
})
