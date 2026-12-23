// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const APP = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const config = require(join(APP, 'electron-builder.config.cjs'))
const IDENTITY = JSON.parse(fs.readFileSync(join(APP, 'src/shared/identity.json'), 'utf8'))
const LEGACY = JSON.parse(fs.readFileSync(join(APP, 'src/shared/identity.legacy.json'), 'utf8'))

const SECRETS = ['CSC_LINK', 'CSC_KEY_PASSWORD', 'APPLE_API_KEY', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER', 'APPLE_TEAM_ID']
const releaseEnv = () => ({ NISSO_RELEASE: '1', ...Object.fromEntries(SECRETS.map((k) => [k, 'x'])) })
const withRepo = { ...IDENTITY, github: { owner: 'o', repo: 'r' } }

/** Keys of a plist's top dict whose value is <true/>; throws when the file is not a flat boolean plist. */
function plistTrueKeys(file) {
  const s = fs.readFileSync(file, 'utf8')
  const m = /^<\?xml[^>]*\?>\s*<!DOCTYPE plist[^>]*>\s*<plist version="1\.0">\s*<dict>([\s\S]*)<\/dict>\s*<\/plist>\s*$/.exec(s)
  if (!m) throw new Error(`${file}: not a plist`)
  const body = m[1].replace(/<!--[\s\S]*?-->/g, '').trim()
  const keys = []
  const re = /<key>([^<]+)<\/key>\s*<true\/>\s*/y
  let x
  let end = 0
  while ((x = re.exec(body))) {
    keys.push(x[1])
    end = re.lastIndex
  }
  if (end !== body.length) throw new Error(`${file}: unexpected content`)
  return keys
}

describe('electron-builder.config.cjs', () => {
  it("local mode equals today's build", () => {
    const c = config({})
    expect(c.appId).toBe(LEGACY.appId)
    expect(c.productName).toBe(IDENTITY.productName)
    expect(c.protocols).toEqual([{ name: IDENTITY.productName, schemes: [IDENTITY.scheme] }])
    expect(c.extraMetadata).toEqual({ name: IDENTITY.name })
    expect(c.mac.target).toEqual(['dir'])
    expect(c.mac.identity).toBeNull()
    expect(c.mac.hardenedRuntime).toBe(false)
    expect(c.mac.notarize).toBeUndefined()
    expect(c.afterPack).toBe('scripts/seal-app.cjs')
    expect(c.afterSign).toBeUndefined()
    expect(c.publish).toBeUndefined()
    expect(c.directories).toEqual({ output: 'release', buildResources: 'build' })
    expect(c.files).toEqual(['out/**/*', 'package.json'])
    // Fix wave I4: a real build excludes the packages main never loads; the size budget runs after the artifacts.
    expect(config({}, IDENTITY, ['!**/node_modules/lucide-react/**']).files).toEqual(['out/**/*', 'package.json', '!**/node_modules/lucide-react/**'])
    expect(c.electronLanguages).toEqual(['en', 'hu'])
    expect(c.dmg).toEqual({ sign: false, format: 'ULFO' })
    expect(c.afterAllArtifactBuild).toBe('scripts/check-size.cjs')
    expect(c.asarUnpack).toEqual(['**/node_modules/node-pty/**', '**/node_modules/sherpa-onnx-darwin-arm64/**'])
    expect(c.extraResources).toEqual([
      { from: 'engine.lock.json', to: 'engine.lock.json' },
      { from: 'build/THIRD_PARTY_NOTICES.txt', to: 'THIRD_PARTY_NOTICES.txt' },
      { from: 'build/glass.node', to: 'glass.node' },
      { from: 'node_modules/electron/dist/LICENSE', to: 'LICENSE.electron.txt' },
      { from: 'node_modules/electron/dist/LICENSES.chromium.html', to: 'LICENSES.chromium.html' },
      { from: 'engine/plugins/claude-subscription-directsdk', to: 'engine-plugins/claude-subscription-directsdk', filter: ['**/*', '!**/__pycache__/**'] },
      { from: 'engine/importer', to: 'engine-importer', filter: ['**/*', '!**/__pycache__/**'] }
    ])
    expect(c.mac.category).toBe('public.app-category.productivity')
    expect(c.mac.icon).toBe('build/icon.icns')
    expect(c.forceCodeSigning).toBe(false)
  })

  it('signed and release builds fail when signing did not happen (forceCodeSigning)', () => {
    expect(config({ CSC_NAME: 'x' }).forceCodeSigning).toBe(true)
    expect(config(releaseEnv(), withRepo).forceCodeSigning).toBe(true)
  })

  it('a build that expects signing refuses local mode (dist:signed without a certificate)', () => {
    expect(() => config({ NISSO_EXPECT_SIGNED: '1' })).toThrow(/CSC_LINK|CSC_NAME/)
    expect(config({ NISSO_EXPECT_SIGNED: '1', CSC_NAME: 'x' }).mac.hardenedRuntime).toBe(true)
    const pkg = JSON.parse(fs.readFileSync(join(APP, 'package.json'), 'utf8'))
    expect(pkg.scripts['dist:signed']).toContain('NISSO_EXPECT_SIGNED=1')
  })

  it('signed mode signs with hardened runtime, no notarization, no publish', () => {
    for (const env of [{ CSC_NAME: 'Developer ID Application: X' }, { CSC_LINK: 'x' }]) {
      const c = config(env)
      expect(c.mac.identity).toBeUndefined()
      expect(c.mac.hardenedRuntime).toBe(true)
      expect(c.mac.notarize).toBe(false)
      expect(c.mac.entitlements).toBe('build/entitlements.mac.plist')
      expect(c.mac.entitlementsInherit).toBe('build/entitlements.mac.inherit.plist')
      expect(c.mac.target).toEqual([{ target: 'dmg', arch: ['arm64'] }, { target: 'zip', arch: ['arm64'] }])
      expect(c.afterSign).toBe('scripts/verify-signature.cjs')
      expect(c.afterPack).not.toBe('scripts/seal-app.cjs')
      expect(c.publish).toBeUndefined()
    }
  })

  it('release mode signs, notarizes and drafts', () => {
    const c = config(releaseEnv(), withRepo)
    expect(c.mac.target).toEqual([{ target: 'dmg', arch: ['arm64'] }, { target: 'zip', arch: ['arm64'] }])
    expect(c.mac.hardenedRuntime).toBe(true)
    expect(c.mac.notarize).toBe(true)
    expect(c.mac.minimumSystemVersion).toBe('13.0')
    expect(c.mac.extendInfo.NSAppleEventsUsageDescription).toMatch(/\w/)
    expect(c.mac.extendInfo.NSScreenCaptureUsageDescription).toMatch(/\w/)
    // Also true in the VPS view, where the sound leaves this Mac.
    expect(c.mac.extendInfo.NSMicrophoneUsageDescription).toContain('Your voice goes only to your own machine.')
    expect(c.dmg).toEqual({ sign: false, format: 'ULFO' })
    expect(c.publish[0]).toEqual({ provider: 'github', owner: 'o', repo: 'r', releaseType: 'draft' })
  })

  it('release mode without notarization env throws', () => {
    for (const k of SECRETS) {
      const env = releaseEnv()
      delete env[k]
      env.APPLE_API_KEY_ID = k === 'APPLE_API_KEY_ID' ? undefined : 'secret-value-123'
      let msg = ''
      try {
        config(env, withRepo)
      } catch (e) {
        msg = e.message
      }
      expect(msg).toContain(k)
      expect(msg).not.toContain('secret-value-123')
    }
  })

  it("electron-builder's own call (a read-config request) reads process.env", () => {
    const request = { packageKey: 'build', configFilename: 'electron-builder.config.cjs', projectDir: APP, packageMetadata: null }
    vi.stubEnv('NISSO_RELEASE', '')
    vi.stubEnv('CSC_LINK', '')
    vi.stubEnv('CSC_NAME', 'Developer ID Application: Test')
    try {
      // The asar excludes and the out/ scan come from a build; this test is about the env only.
      // The pin guard reads the real lock (placeholders) unless given one; this test is about the env only.
      const pinned = { packs: { 'darwin-arm64': Object.fromEntries(['core', 'memory', 'memory-local'].map((k) => [k, { id: 'e-1', url: 'https://x.example/p', sha256: 'a'.repeat(64), size: 1 }])) } }
      expect(config(request, undefined, [], () => [], pinned).mac.hardenedRuntime).toBe(true)
      expect(() => config(request, undefined, [], () => [], { packs: {} })).toThrow(/pin-packs/)
      vi.stubEnv('CSC_NAME', '')
      expect(config(request, undefined, [], () => []).mac.identity).toBeNull()
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('release mode refuses placeholder or missing engine pack pins (core, memory, memory-local)', () => {
    const ref = (sha) => ({ id: 'e-1', url: 'https://x.example/p.tar.xz', sha256: sha, size: 1 })
    const lock = (p) => ({ packs: { 'darwin-arm64': p } })
    const real = { core: ref('a'.repeat(64)), memory: ref('b'.repeat(64)), 'memory-local': ref('c'.repeat(64)) }
    expect(() => config(releaseEnv(), withRepo, [], () => [], lock(real))).not.toThrow()
    expect(() => config(releaseEnv(), withRepo, [], () => [], lock({ ...real, 'memory-local': ref('0'.repeat(64)) }))).toThrow(/memory-local/)
    expect(() => config(releaseEnv(), withRepo, [], () => [], { packs: {} })).toThrow(/core, memory, memory-local/)
    const bundled = JSON.parse(fs.readFileSync(join(APP, 'engine.lock.json'), 'utf8'))
    expect(() => config(releaseEnv(), withRepo, [], () => [], bundled)).not.toThrow()
    // A real-looking sha256 on a reserved .invalid host is a placeholder too.
    const invalidHost = { ...real, memory: { ...ref('d'.repeat(64)), url: 'https://engine-packs.invalid/m.tar.xz' } }
    expect(() => config(releaseEnv(), withRepo, [], () => [], lock(invalidHost))).toThrow(/no real pin for memory\./)
  })

  it('signed mode (CSC_LINK without NISSO_RELEASE) refuses placeholder pins too; local builds do not care', () => {
    const ref = (sha, url = 'https://x.example/p.tar.xz') => ({ id: 'e-1', url, sha256: sha, size: 1 })
    const lock = (p) => ({ packs: { 'darwin-arm64': p } })
    const real = { core: ref('a'.repeat(64)), memory: ref('b'.repeat(64)), 'memory-local': ref('c'.repeat(64)) }
    const signedEnv = { CSC_LINK: 'x' }
    expect(() => config(signedEnv, withRepo, [], () => [], lock(real))).not.toThrow()
    expect(() => config(signedEnv, withRepo, [], () => [], lock({ ...real, core: ref('0'.repeat(64)) }))).toThrow(/Signed build.*core/)
    expect(() => config(signedEnv, withRepo, [], () => [], lock({ ...real, core: ref('a'.repeat(64), 'https://engine-packs.invalid/c.tar.xz') }))).toThrow(/core/)
    expect(() => config({}, withRepo, [], () => [], lock({}))).not.toThrow()
  })

  it('release mode without a GitHub repo throws', () => {
    expect(() => config(releaseEnv(), { ...IDENTITY, github: null })).toThrow(/github/i)
  })

  it('entitlements are minimal', () => {
    const main = plistTrueKeys(join(APP, 'build/entitlements.mac.plist'))
    const inherit = plistTrueKeys(join(APP, 'build/entitlements.mac.inherit.plist'))
    expect(main.sort()).toEqual([
      'com.apple.security.automation.apple-events',
      'com.apple.security.cs.allow-jit',
      'com.apple.security.cs.allow-unsigned-executable-memory',
      'com.apple.security.device.audio-input'
    ])
    expect(inherit.sort()).toEqual(['com.apple.security.cs.allow-jit', 'com.apple.security.cs.allow-unsigned-executable-memory'])
    for (const f of ['entitlements.mac.plist', 'entitlements.mac.inherit.plist']) {
      expect(fs.readFileSync(join(APP, 'build', f), 'utf8')).not.toContain('disable-library-validation')
    }
  })

  it('package.json has no build block, and every dist:* script passes the config', () => {
    const pkg = JSON.parse(fs.readFileSync(join(APP, 'package.json'), 'utf8'))
    expect(pkg.build).toBeUndefined()
    const dist = Object.entries(pkg.scripts).filter(([k]) => k.startsWith('dist:'))
    expect(dist.map(([k]) => k).sort()).toEqual(['dist:dir', 'dist:local', 'dist:release', 'dist:signed'])
    for (const [, cmd] of dist) expect(cmd).toContain('--config electron-builder.config.cjs')
    expect(pkg.scripts['dist:release']).toContain('NISSO_RELEASE=1')
  })
})

describe('coexistence test build guard', () => {
  it('a local build may carry ENGINE_TEST_BUILD', () => {
    expect(() => config({ ENGINE_TEST_BUILD: '/x.json' }, IDENTITY, [])).not.toThrow()
  })
  it('a signed or release build with ENGINE_TEST_BUILD set is refused', () => {
    expect(() => config({ CSC_NAME: 'x', ENGINE_TEST_BUILD: '/x.json' }, IDENTITY, [])).toThrow(/ENGINE_TEST_BUILD/)
    expect(() => config({ ...releaseEnv(), ENGINE_TEST_BUILD: '/x.json' }, withRepo, [])).toThrow(/ENGINE_TEST_BUILD/)
  })
})

describe('a published build without an Apple certificate (release:publish sets PUBLISH_BUILD=1)', () => {
  const env = { PUBLISH_BUILD: '1' }
  const ref = (sha) => ({ id: 'e-1', url: 'https://x.example/p.tar.xz', sha256: sha, size: 1 })
  const pinned = { packs: { 'darwin-arm64': { core: ref('a'.repeat(64)), memory: ref('b'.repeat(64)), 'memory-local': ref('c'.repeat(64)) } } }

  it('is still the local build that we seal ourselves', () => {
    expect(config(env, withRepo, [], () => [], pinned)).toEqual(config({}, withRepo, []))
  })
  it('refuses unpinned packs, ENGINE_TEST_BUILD and bundles that carry the test overrides', () => {
    expect(() => config(env, withRepo, [], () => [], { packs: {} })).toThrow(/no real pin/)
    expect(() => config({ ...env, ENGINE_TEST_BUILD: '/x.json' }, withRepo, [], () => [], pinned)).toThrow(/ENGINE_TEST_BUILD/)
    expect(() => config(env, withRepo, [], () => [{ file: 'out/main/index.js', what: 'test-build marker' }], pinned)).toThrow(/out\/main\/index\.js/)
  })
})
