// @vitest-environment node
import { describe, it, expect, beforeEach } from 'vitest'
import fs from 'node:fs'
import { join } from 'node:path'
import { decodeError } from '../../shared/i18n/errors'
import { loadLock, packFor, parseLock, PLACEHOLDER_SHA256, serverPackFor, type EngineLock } from './lock'
import { isolateHome } from './fixtures'

const codeOf = (fn: () => unknown): string | null => {
  try {
    fn()
  } catch (e) {
    return decodeError(e)?.code ?? null
  }
  return null
}

const REF = { id: 'e-0.23.6-1', url: 'https://example.invalid/core.tar.zst', sha256: 'a'.repeat(64), size: 1234 }

function base(): EngineLock {
  return {
    schema: 1,
    hermes: { tag: 'v0.23.6', commit: 'a6d60eda2aa6d0bf59189a79647ca8e35600a141' },
    hindsight: { version: '0.9.1' },
    python: { hermes: '3.14', hindsight: '3.12' },
    external: { tested: { min: '0.23.0', maxExclusive: '0.25.0' } },
    packs: {}
  }
}

describe('engine lock', () => {
  let HOME: string
  beforeEach(() => {
    HOME = isolateHome()
  })

  it('the bundled lock parses', () => {
    const lock = loadLock()
    expect(lock.schema).toBe(1)
    expect(lock.hermes).toEqual({ tag: 'v0.23.6', commit: 'a6d60eda2aa6d0bf59189a79647ca8e35600a141' })
    expect(lock.hindsight.version).toBe('0.9.1')
    expect(lock.python).toEqual({ hermes: '3.14', hindsight: '3.12' })
    expect(lock.external.tested).toEqual({ min: '0.23.0', maxExclusive: '0.25.0' })
    // Real pins for every kind (scripts/engine/pin-packs.mjs, the release repo).
    expect(Object.keys(lock.packs['darwin-arm64'] ?? {})).toEqual(['core', 'memory', 'memory-local'])
    for (const k of ['core', 'memory', 'memory-local'] as const) expect(packFor(lock, k, 'darwin', 'arm64')?.url).toMatch(/^https:\/\/github\.com\/nissohq\/nisso-releases\//)
  })

  it('the bundled lock pins the model of dictation; an older lock has none; names that leave the folder are refused', () => {
    expect(loadLock().dictation?.files.map((f) => f.name)).toEqual(['encoder.int8.onnx', 'decoder.int8.onnx', 'joiner.int8.onnx', 'tokens.txt'])
    // The id is the folder's name on the owner's machine: another one downloads 670 MB again.
    expect(loadLock().dictation?.id).toBe('parakeet-tdt-0.6b-v3-int8')
    for (const f of loadLock().dictation!.files) expect(f.url).toBe(`https://github.com/nissohq/nisso-releases/releases/download/dictation-parakeet-tdt-0.6b-v3-int8-1/${f.name}`)
    expect(parseLock(base()).dictation).toBeUndefined()
    const file = { name: 'a.onnx', url: 'https://example.invalid/a.onnx', sha256: 'a'.repeat(64), size: 1 }
    const pin = (id: string, f: object) => ({ ...base(), dictation: { id, files: [{ ...file, ...f }] } })
    expect(codeOf(() => parseLock(pin('m-1', {})))).toBeNull()
    for (const bad of [pin('../m', {}), pin('m-1', { name: '../a' }), pin('m-1', { name: 'a/b' }), pin('m-1', { url: 'http://example.invalid/a' }), pin('m-1', { sha256: 'x' })]) expect(codeOf(() => parseLock(bad))).toBe('engine.lockInvalid')
  })

  it('loadLock reads a given file', () => {
    const f = join(HOME, 'lock.json')
    fs.writeFileSync(f, JSON.stringify(base()))
    expect(loadLock(f).hermes.tag).toBe('v0.23.6')
    fs.writeFileSync(f, '{nope')
    expect(codeOf(() => loadLock(f))).toBe('engine.lockInvalid')
  })

  it('rejects a bad sha256, an http url and a short commit', () => {
    const withPack = (ref: object) => ({ ...base(), packs: { 'darwin-arm64': { core: { ...REF, ...ref }, memory: null } } })
    expect(codeOf(() => parseLock(withPack({})))).toBeNull()
    expect(codeOf(() => parseLock(withPack({ sha256: 'xyz' })))).toBe('engine.lockInvalid')
    expect(codeOf(() => parseLock(withPack({ url: 'http://example.invalid/core.tar' })))).toBe('engine.lockInvalid')
    expect(codeOf(() => parseLock({ ...base(), hermes: { tag: 'v1', commit: 'fe1a' } }))).toBe('engine.lockInvalid')
    expect(codeOf(() => parseLock(withPack({ id: 'x-1' })))).toBe('engine.lockInvalid')
    expect(codeOf(() => parseLock(withPack({ size: 0 })))).toBe('engine.lockInvalid')
    expect(codeOf(() => parseLock({ ...base(), schema: 2 }))).toBe('engine.lockInvalid')
    expect(codeOf(() => parseLock(null))).toBe('engine.lockInvalid')
  })

  it('packFor returns null off darwin-arm64 and when packs is empty', () => {
    const lock = parseLock({ ...base(), packs: { 'darwin-arm64': { core: REF, memory: null } } })
    expect(packFor(lock, 'core', 'linux', 'x64')).toBeNull()
    expect(packFor(lock, 'core', 'darwin', 'x64')).toBeNull()
    expect(packFor(parseLock(base()), 'core', 'darwin', 'arm64')).toBeNull()
    expect(packFor(lock, 'memory', 'darwin', 'arm64')).toBeNull()
  })

  it('packFor returns the core ref', () => {
    const mem = { ...REF, id: 'e-mem-0.9.1' }
    const lock = parseLock({ ...base(), packs: { 'darwin-arm64': { core: REF, memory: mem } } })
    expect(packFor(lock, 'core', 'darwin', 'arm64')).toEqual(REF)
    expect(packFor(lock, 'memory', 'darwin', 'arm64')).toEqual(mem)
  })

  it('memory-local pack ref parsed', () => {
    const local = { ...REF, id: 'e-0.23.6-0.9.1-memory-local-1' }
    const lock = parseLock({ ...base(), packs: { 'darwin-arm64': { core: REF, memory: null, 'memory-local': local } } })
    expect(packFor(lock, 'memory-local', 'darwin', 'arm64')).toEqual(local)
    expect(packFor(lock, 'memory-local', 'linux', 'x64')).toBeNull()
    // Absent (older locks) or null: no pack.
    expect(packFor(parseLock({ ...base(), packs: { 'darwin-arm64': { core: REF, memory: null } } }), 'memory-local', 'darwin', 'arm64')).toBeNull()
    expect(codeOf(() => parseLock({ ...base(), packs: { 'darwin-arm64': { core: REF, memory: null, 'memory-local': { ...local, sha256: 'x' } } } }))).toBe('engine.lockInvalid')
  })

  it('server packs: parsed per Linux arch, null when absent or a placeholder; bad pins refused', () => {
    const x64 = { url: 'https://example.invalid/server-linux-x64.tar.zst', sha256: 'c'.repeat(64), size: 99, coreId: 'e-0.23.6-0.9.1-core-2' }
    const lock = parseLock({ ...base(), server: { 'linux-x64': x64 } })
    expect(serverPackFor(lock, 'x64')).toEqual(x64)
    expect(serverPackFor(lock, 'arm64')).toBeNull()
    expect(serverPackFor(parseLock(base()), 'x64')).toBeNull()
    expect(serverPackFor(parseLock({ ...base(), server: { 'linux-x64': { ...x64, sha256: PLACEHOLDER_SHA256 } } }), 'x64')).toBeNull()
    for (const bad of [{ url: 'http://example.invalid/s.tar.zst' }, { sha256: 'x' }, { size: 0 }, { coreId: 'core-2' }]) {
      expect(codeOf(() => parseLock({ ...base(), server: { 'linux-x64': { ...x64, ...bad } } }))).toBe('engine.lockInvalid')
    }
  })

  it('the bundled server pins: the release repo, and the same core pack id as the Mac core (a move needs it)', () => {
    const lock = loadLock()
    for (const arch of ['x64', 'arm64'] as const) {
      const ref = serverPackFor(lock, arch)
      if (!ref) continue
      expect(ref.url).toMatch(new RegExp(`^https://github\\.com/nissohq/nisso-releases/releases/download/server-v[^/]+/server-linux-${arch}\\.tar\\.zst$`))
      expect(ref.coreId).toBe(packFor(lock, 'core', 'darwin', 'arm64')?.id)
    }
    expect(serverPackFor(lock, 'x64')).not.toBeNull()
  })
})
