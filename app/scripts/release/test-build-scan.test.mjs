// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const { scanTestBuild, TEST_BUILD_MARKER } = require('./test-build-scan.cjs')
const config = require('../../electron-builder.config.cjs')
const IDENTITY = require('../../src/shared/identity.json')

let app
const put = (rel, text) => {
  fs.mkdirSync(join(app, rel, '..'), { recursive: true })
  fs.writeFileSync(join(app, rel), text)
}
beforeEach(() => {
  app = fs.mkdtempSync(join(os.tmpdir(), 'scan-'))
  put('out/main/index.js', 'const x = null;\n')
  put('out/server/index.mjs', 'export {}\n')
})
afterEach(() => fs.rmSync(app, { recursive: true, force: true }))

describe('build-output guard for the engine test overrides', () => {
  it('a clean build has no hit', () => expect(scanTestBuild(app, null)).toEqual([]))

  it('finds the marker, a file:// pack url and the DEV key body in main, preload or server bundles', () => {
    put('out/main/chunk.js', `const t = {"marker":"${TEST_BUILD_MARKER}"}`)
    put('out/server/index.mjs', 'const u = "file:///Users/Shared/nisse-kit/engine-darwin-arm64-core.tar.xz"')
    put('out/preload/index.cjs', 'MCowBQYDK2VwAyEAdevkeybody')
    expect(scanTestBuild(app, 'MCowBQYDK2VwAyEAdevkeybody').map((h) => h.what).sort()).toEqual(['DEV engine public key', 'file:// engine pack url', 'test-build marker'])
  })

  it('electron-builder refuses a signed or release build whose bundles carry the overrides, without the env var', () => {
    const dirty = () => [{ file: 'out/main/index.js', what: 'test-build marker' }]
    expect(() => config({ CSC_NAME: 'x' }, IDENTITY, [], dirty)).toThrow(/test-build overrides/)
    const release = { NISSO_RELEASE: '1', CSC_LINK: 'x', CSC_KEY_PASSWORD: 'x', APPLE_API_KEY: 'x', APPLE_API_KEY_ID: 'x', APPLE_API_ISSUER: 'x', APPLE_TEAM_ID: 'x' }
    expect(() => config(release, { ...IDENTITY, github: { owner: 'o', repo: 'r' } }, [], dirty)).toThrow(/test-build overrides/)
    expect(() => config({ CSC_NAME: 'x' }, IDENTITY, [], () => [])).not.toThrow()
    // A local (unsigned) test build may carry them.
    expect(() => config({}, IDENTITY, [], dirty)).not.toThrow()
  })
})
