import { LAUNCHER_SLUG_KEY } from '../../shared/legacy-names'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { APP_PROTOCOL } from '../../shared/apps'
import { IDENTITY, allPublishedPrefixes, type Identity } from '../../shared/identity'

export interface RunResult { code: number; stdout: string }
export type Run = (cmd: string, args: string[]) => Promise<RunResult>

export const execRun: Run = (cmd, args) =>
  new Promise((resolve) => {
    execFile(cmd, args, { timeout: 30_000 }, (err, stdout) => {
      const code = err ? (typeof (err as NodeJS.ErrnoException).code === 'number' ? ((err as NodeJS.ErrnoException).code as unknown as number) : 1) : 0
      resolve({ code, stdout: String(stdout ?? '') })
    })
  })

export interface DesktopOptions {
  /** Where the bundles go: `~/Applications` (injected; tests use a temp dir). */
  appsDir: string
  /** The app's own icon (.icns), used when no icon can be made. */
  defaultIcon: string | null
  run?: Run
  /** Moves a path to the Trash (`shell.trashItem`). */
  trash: (p: string) => Promise<void>
  /** Shows a path in Finder (`shell.showItemInFolder`). */
  reveal: (p: string) => void
  /** The app identity (bundle-id prefix, URL scheme); tests inject a renamed one. Default: `IDENTITY`. */
  identity?: Identity
}

const xml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/** A file-name-safe title: no path separators or colons, no leading dot, at most 60 characters. */
export function bundleName(title: string): string {
  const t = title.replace(/[\\/:*?"<>|\0]/g, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+/, '').slice(0, 60).trim()
  return t || IDENTITY.productName
}

export function infoPlist(slug: string, title: string, prefix: string = IDENTITY.publishedPrefix): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>${xml(title)}</string>
  <key>CFBundleDisplayName</key><string>${xml(title)}</string>
  <key>CFBundleIdentifier</key><string>${prefix}${xml(slug)}</string>
  <key>CFBundleExecutable</key><string>launcher</string>
  <key>CFBundleIconFile</key><string>icon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>11.0</string>
  <key>LSUIElement</key><true/>
  <key>${LAUNCHER_SLUG_KEY}</key><string>${xml(slug)}</string>
</dict>
</plist>
`
}

/** The launcher only hands over to the app (which opens the app window, starting itself if needed). */
export function launcherScript(slug: string, scheme: string = APP_PROTOCOL): string {
  return `#!/bin/bash\nexec /usr/bin/open "${scheme}://apps/${slug}"\n`
}

const BUNDLE_ID = /<key>CFBundleIdentifier<\/key>\s*<string>([^<]*)<\/string>/
const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/
const LAUNCHER_SCHEME = /open "([a-z][a-z0-9+.-]*):\/\/apps\//

const SIZES: [string, number][] = [
  ['icon_16x16', 16], ['icon_16x16@2x', 32], ['icon_32x32', 32], ['icon_32x32@2x', 64],
  ['icon_128x128', 128], ['icon_128x128@2x', 256], ['icon_256x256', 256], ['icon_256x256@2x', 512],
  ['icon_512x512', 512], ['icon_512x512@2x', 1024]
]

/** Minimal `.app` bundles that open a published app through `<scheme>://apps/<slug>`. */
export function createDesktopInstaller(o: DesktopOptions) {
  const run = o.run ?? execRun
  const id = o.identity ?? IDENTITY
  // A bundle installed before a rename carries a legacy prefix: still ours to find, open and uninstall.
  const prefixes = allPublishedPrefixes(id)

  /** Every bundle in appsDir that is one of ours: its path, slug, bundle-id prefix and launcher scheme. */
  function bundles(): { path: string; slug: string; prefix: string; scheme: string | null }[] {
    let names: string[]
    try {
      names = fs.readdirSync(o.appsDir)
    } catch {
      return []
    }
    const out: { path: string; slug: string; prefix: string; scheme: string | null }[] = []
    for (const n of names) {
      if (!n.endsWith('.app')) continue
      const b = path.join(o.appsDir, n)
      let bundleId: string | undefined
      try {
        bundleId = BUNDLE_ID.exec(fs.readFileSync(path.join(b, 'Contents', 'Info.plist'), 'utf8'))?.[1]
      } catch {
        continue
      }
      const prefix = bundleId ? prefixes.find((p) => bundleId.startsWith(p)) : undefined
      const slug = prefix && bundleId ? bundleId.slice(prefix.length) : ''
      if (!prefix || !SLUG.test(slug)) continue
      let scheme: string | null = null
      try {
        scheme = LAUNCHER_SCHEME.exec(fs.readFileSync(path.join(b, 'Contents', 'MacOS', 'launcher'), 'utf8'))?.[1] ?? null
      } catch {
        /* no launcher: nothing to rewrite */
      }
      out.push({ path: b, slug, prefix, scheme })
    }
    return out
  }

  /** The installed bundle of a slug (found by its Info.plist marker, so renames and title clashes do not matter). */
  function find(slug: string): string | null {
    let names: string[]
    try {
      names = fs.readdirSync(o.appsDir)
    } catch {
      return null
    }
    for (const n of names) {
      if (!n.endsWith('.app')) continue
      try {
        const plist = fs.readFileSync(path.join(o.appsDir, n, 'Contents', 'Info.plist'), 'utf8')
        if (prefixes.some((p) => plist.includes(`<string>${p}${xml(slug)}</string>`))) return path.join(o.appsDir, n)
      } catch {
        /* not one of ours */
      }
    }
    return null
  }

  /** icon.icns from a PNG (center square, all iconset sizes); false when sips/iconutil are missing or fail. */
  async function makeIcns(png: string, out: string, work: string): Promise<boolean> {
    try {
      const base = path.join(work, 'base.png')
      fs.copyFileSync(png, base)
      const dims = await run('/usr/bin/sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', base])
      if (dims.code !== 0) return false
      const w = Number(/pixelWidth:\s*(\d+)/.exec(dims.stdout)?.[1])
      const h = Number(/pixelHeight:\s*(\d+)/.exec(dims.stdout)?.[1])
      if (!w || !h) return false
      const m = Math.min(w, h)
      if ((await run('/usr/bin/sips', ['-c', String(m), String(m), base])).code !== 0) return false
      const set = path.join(work, 'icon.iconset')
      fs.mkdirSync(set, { recursive: true })
      for (const [name, px] of SIZES) {
        const r = await run('/usr/bin/sips', ['-z', String(px), String(px), base, '--out', path.join(set, `${name}.png`)])
        if (r.code !== 0) return false
      }
      if ((await run('/usr/bin/iconutil', ['-c', 'icns', set, '-o', out])).code !== 0) return false
      return fs.existsSync(out)
    } catch {
      return false
    }
  }

  return {
    appsDir: o.appsDir,
    find,
    isInstalled: (slug: string): boolean => find(slug) !== null,

    /** Slugs of installed bundles with a legacy bundle-id prefix or a launcher that opens a legacy scheme. */
    legacySlugs(): string[] {
      const legacy = bundles().filter((b) => b.prefix !== id.publishedPrefix || (b.scheme !== null && b.scheme !== id.scheme))
      return [...new Set(legacy.map((b) => b.slug))].sort()
    },

    /** Creates (or refreshes) `<appsDir>/<Title>.app`; returns its path. `iconPng` is the app's icon.png or a thumbnail. */
    async install(app: { slug: string; title: string }, iconPng: string | null): Promise<string> {
      fs.mkdirSync(o.appsDir, { recursive: true })
      const existing = find(app.slug)
      const name = bundleName(app.title)
      let dest = existing ?? path.join(o.appsDir, `${name}.app`)
      if (!existing && fs.existsSync(dest)) dest = path.join(o.appsDir, `${name} (${app.slug}).app`)
      const staging = `${dest}.installing`
      fs.rmSync(staging, { recursive: true, force: true })
      const work = fs.mkdtempSync(path.join(os.tmpdir(), 'nisso-icon-'))
      try {
        fs.mkdirSync(path.join(staging, 'Contents', 'MacOS'), { recursive: true })
        fs.mkdirSync(path.join(staging, 'Contents', 'Resources'), { recursive: true })
        fs.writeFileSync(path.join(staging, 'Contents', 'Info.plist'), infoPlist(app.slug, app.title, id.publishedPrefix))
        const launcher = path.join(staging, 'Contents', 'MacOS', 'launcher')
        fs.writeFileSync(launcher, launcherScript(app.slug, id.scheme), { mode: 0o755 })
        fs.chmodSync(launcher, 0o755)
        const icns = path.join(staging, 'Contents', 'Resources', 'icon.icns')
        const made = iconPng ? await makeIcns(iconPng, icns, work) : false
        if (!made && o.defaultIcon && fs.existsSync(o.defaultIcon)) fs.copyFileSync(o.defaultIcon, icns)
        await run('/usr/bin/codesign', ['--force', '--sign', '-', staging]).catch(() => undefined)
        if (existing) await o.trash(existing)
        fs.renameSync(staging, dest)
      } catch (e) {
        fs.rmSync(staging, { recursive: true, force: true })
        throw e
      } finally {
        fs.rmSync(work, { recursive: true, force: true })
      }
      return dest
    },

    /** Moves the bundle to the Trash; false when nothing was installed. */
    async uninstall(slug: string): Promise<boolean> {
      const b = find(slug)
      if (!b) return false
      await o.trash(b)
      return true
    },

    /** Shows the bundle in Finder (so it can be dragged to the Dock); false when not installed. */
    reveal(slug: string): boolean {
      const b = find(slug)
      if (!b) return false
      o.reveal(b)
      return true
    }
  }
}

export type DesktopInstaller = ReturnType<typeof createDesktopInstaller>
