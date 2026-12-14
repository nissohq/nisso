// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { engineTestBuildFromEnv, packRef, TEST_BUILD_MARKER } from './test-build.mjs'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'

const PEM = '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEA8HealN494xR2BE7ikU++4gNNW2hQhFHp6ZDx38ajaB0=\n-----END PUBLIC KEY-----\n'

describe('engine test build config (coexistence test DMG only)', () => {
  it('is null without ENGINE_TEST_BUILD: a normal build inlines no override', () => {
    expect(engineTestBuildFromEnv({})).toBeNull()
    expect(engineTestBuildFromEnv({ ENGINE_TEST_BUILD: '' })).toBeNull()
  })

  it('reads the named config', () => {
    const core = { id: 'e-1-core-1', url: 'file:///Users/Shared/nisse-kit/engine-darwin-arm64-core.tar.xz', sha256: 'a'.repeat(64), size: 3 }
    const text = JSON.stringify({ publicKey: PEM, packs: { core, memory: null }, autoInstall: ['core'] })
    expect(engineTestBuildFromEnv({ ENGINE_TEST_BUILD: '/c.json' }, () => text)).toEqual({ marker: TEST_BUILD_MARKER, publicKey: PEM, packs: { core, memory: null, 'memory-local': null }, autoInstall: ['core'] })
  })

  it('refuses a config without a key or with an unknown pack kind', () => {
    expect(() => engineTestBuildFromEnv({ ENGINE_TEST_BUILD: '/c' }, () => JSON.stringify({ packs: { core: {} }, autoInstall: [] }))).toThrow(/publicKey/)
    expect(() => engineTestBuildFromEnv({ ENGINE_TEST_BUILD: '/c' }, () => JSON.stringify({ publicKey: PEM, packs: { core: {} }, autoInstall: ['x'] }))).toThrow(/autoInstall/)
  })

  it('validates each pack ref: id, file:/https: url, sha256, size', () => {
    const ok = { id: 'e-1-core-1', url: 'file:///k/engine-darwin-arm64-core.tar.xz', sha256: 'a'.repeat(64), size: 3 }
    const cfg = (core) => () => JSON.stringify({ publicKey: PEM, packs: { core, memory: null }, autoInstall: [] })
    const env = { ENGINE_TEST_BUILD: '/c' }
    expect(() => engineTestBuildFromEnv(env, cfg({ ...ok, url: 'http://x/p.tar.xz' }))).toThrow(/url/)
    expect(() => engineTestBuildFromEnv(env, cfg({ ...ok, url: 'not a url' }))).toThrow(/url/)
    expect(() => engineTestBuildFromEnv(env, cfg({ ...ok, sha256: 'xyz' }))).toThrow(/sha256/)
    expect(() => engineTestBuildFromEnv(env, cfg({ ...ok, size: 0 }))).toThrow(/size/)
    expect(() => engineTestBuildFromEnv(env, cfg({ ...ok, id: '../x' }))).toThrow(/id/)
    expect(engineTestBuildFromEnv(env, cfg({ ...ok, url: 'https://example.com/p.tar.xz' }))).not.toBeNull()
  })

  it('the marker is the one the release guard scans for', () => {
    const require = createRequire(import.meta.url)
    expect(require('../release/test-build-scan.cjs').TEST_BUILD_MARKER).toBe(TEST_BUILD_MARKER)
  })

  it('packRef: file:// url, sha256 and size from the pack file itself (core, memory, memory-local)', () => {
    const kit = fs.mkdtempSync(join(os.tmpdir(), 'kit-'))
    const abcd = createHash('sha256').update('abcd').digest('hex')
    fs.writeFileSync(join(kit, 'engine-darwin-arm64-core.tar.xz'), 'abcd')
    // No sidecar needed; a sidecar that disagrees is refused.
    expect(packRef(kit, 'core', () => 'e-1-core-1')).toEqual({ id: 'e-1-core-1', url: pathToFileURL(join(kit, 'engine-darwin-arm64-core.tar.xz')).href, sha256: abcd, size: 4 })
    fs.writeFileSync(join(kit, 'engine-darwin-arm64-core.tar.xz.sha256'), `${'b'.repeat(64)}  x\n`)
    expect(() => packRef(kit, 'core', () => 'e-1-core-1')).toThrow(/does not match/)
    fs.writeFileSync(join(kit, 'engine-darwin-arm64-memory-local.tar.xz'), 'xy')
    expect(packRef(kit, 'memory-local', () => 'e-1-ml-1')).toMatchObject({ id: 'e-1-ml-1', size: 2 })
    expect(packRef(kit, 'memory', () => 'x')).toBeNull()
    // A symlinked pack file (or sidecar) is refused (lstat).
    const real = join(kit, 'elsewhere.tar.xz')
    fs.writeFileSync(real, 'zz')
    fs.symlinkSync(real, join(kit, 'engine-darwin-arm64-memory.tar.xz'))
    expect(() => packRef(kit, 'memory', () => 'e-1-m-1')).toThrow(/not a regular file/)
    fs.rmSync(join(kit, 'engine-darwin-arm64-core.tar.xz.sha256'))
    fs.symlinkSync(real, join(kit, 'engine-darwin-arm64-core.tar.xz.sha256'))
    expect(() => packRef(kit, 'core', () => 'e-1-core-1')).toThrow(/not a regular file/)
    fs.rmSync(kit, { recursive: true, force: true })
  })

  it('the config carries memory-local and may auto-install it', () => {
    const ref = (k) => ({ id: `e-1-${k}-1`, url: `file:///k/engine-darwin-arm64-${k}.tar.xz`, sha256: 'a'.repeat(64), size: 3 })
    const text = JSON.stringify({ publicKey: PEM, packs: { core: ref('core'), memory: ref('memory'), 'memory-local': ref('memory-local') }, autoInstall: ['core', 'memory-local'] })
    const c = engineTestBuildFromEnv({ ENGINE_TEST_BUILD: '/c.json' }, () => text)
    expect(c.packs['memory-local']).toEqual(ref('memory-local'))
    expect(c.autoInstall).toEqual(['core', 'memory-local'])
    const bad = JSON.stringify({ publicKey: PEM, packs: { core: ref('core'), 'memory-local': { ...ref('memory-local'), sha256: 'x' } }, autoInstall: [] })
    expect(() => engineTestBuildFromEnv({ ENGINE_TEST_BUILD: '/c.json' }, () => bad)).toThrow(/memory-local.sha256/)
  })
})
