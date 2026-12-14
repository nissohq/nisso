// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import bundled from '../../../engine.lock.json' with { type: 'json' }
import { loadLock, lockWithTestBuild, packFor } from './lock'
import { ENGINE_RELEASE_PUBLIC_KEY, PINNED_RELEASE_PUBLIC_KEY, releaseKey } from './release-key'
import { autoInstallKinds, ENGINE_TEST_BUILD, engineFetch, withFileUrls, type EngineTestBuild } from './test-build'

const core = { id: 'e-0.23.6-0.9.1-core-1', url: 'file:///Users/Shared/nisse-kit/engine-darwin-arm64-core.tar.xz', sha256: 'a'.repeat(64), size: 10 }
const build: EngineTestBuild = { publicKey: 'PEM', packs: { core, memory: null }, autoInstall: ['core', 'memory'] }

describe('engine test build overrides', () => {
  it('a normal build (and the tests) has none: no DEV key, no local packs, nothing auto-installed', () => {
    expect(ENGINE_TEST_BUILD).toBeNull()
    expect(ENGINE_RELEASE_PUBLIC_KEY).toBe(PINNED_RELEASE_PUBLIC_KEY)
    expect(loadLock()).toEqual(lockWithTestBuild(bundled, null))
    expect(JSON.stringify(loadLock())).not.toContain('file:')
    expect(autoInstallKinds(null, 'builtin', { core: null, memory: null })).toEqual([])
  })

  it('the DEV key wins only in a test build; otherwise the pinned release key (whatever it is)', () => {
    expect(releaseKey(null, 'PINNED')).toBe('PINNED')
    expect(releaseKey(null, null)).toBeNull()
    expect(releaseKey({ publicKey: 'DEV' }, 'PINNED')).toBe('DEV')
  })

  it('the normal lock still refuses a file:// pack', () => {
    expect(() => lockWithTestBuild({ ...bundled, packs: { 'darwin-arm64': { core, memory: null } } }, null)).toThrow()
  })

  it('a test build pins its packs (file:// allowed) over the bundled lock', () => {
    expect(lockWithTestBuild(bundled, build).packs['darwin-arm64']?.core).toEqual(core)
  })

  it('auto-installs only missing kinds, built-in mode only, memory only when the kit has it', () => {
    expect(autoInstallKinds(build, 'external', { core: null, memory: null })).toEqual([])
    expect(autoInstallKinds(build, 'builtin', { core: null, memory: null })).toEqual(['core'])
    expect(autoInstallKinds(build, 'builtin', { core: 'x', memory: null })).toEqual([])
    const withLocal: EngineTestBuild = { ...build, packs: { ...build.packs, 'memory-local': { id: 'e-ml', url: 'file:///k/ml.tar.xz', sha256: 'a'.repeat(64), size: 1 } }, autoInstall: ['core', 'memory-local'] }
    expect(autoInstallKinds(withLocal, 'builtin', { core: 'x', memory: null, memoryLocal: null })).toEqual(['memory-local'])
    expect(autoInstallKinds(withLocal, 'builtin', { core: 'x', memory: null, memoryLocal: 'e-ml' })).toEqual([])
    // The test build pins memory-local over the placeholder, so its Download button and auto-install work.
    expect(packFor(lockWithTestBuild(bundled, withLocal), 'memory-local', 'darwin', 'arm64')?.id).toBe('e-ml')
  })

  it('withFileUrls reads file:// (whole and from a Range offset) and passes other urls on', async () => {
    const dir = fs.mkdtempSync(join(os.tmpdir(), 'tb-'))
    const f = join(dir, 'p.bin')
    fs.writeFileSync(f, '0123456789')
    const inner = vi.fn().mockResolvedValue(new Response('net'))
    const ff = withFileUrls(inner as unknown as typeof fetch)
    const whole = await ff(pathToFileURL(f).href)
    expect(whole.status).toBe(200)
    expect(await whole.text()).toBe('0123456789')
    const part = await ff(pathToFileURL(f).href, { headers: { Range: 'bytes=4-' } })
    expect(part.status).toBe(206)
    expect(part.headers.get('content-range')).toBe('bytes 4-9/10')
    expect(await part.text()).toBe('456789')
    expect((await ff(pathToFileURL(join(dir, 'nope')).href)).status).toBe(404)
    expect(await (await ff('https://example.com/x')).text()).toBe('net')
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('engineFetch has no file:// support outside a test build', async () => {
    await expect(engineFetch(null)('file:///etc/hosts')).rejects.toThrow()
  })
})
