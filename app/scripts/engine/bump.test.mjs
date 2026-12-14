// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bump } from './bump.mjs'
import { parseLock } from '../../src/main/engine/lock'

const BUNDLED = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'engine.lock.json')

describe('engine:bump', () => {
  let dir
  let lockPath
  beforeEach(() => {
    dir = fs.mkdtempSync(join(os.tmpdir(), 'engine-bump-'))
    lockPath = join(dir, 'engine.lock.json')
    const lock = JSON.parse(fs.readFileSync(BUNDLED, 'utf8'))
    lock.packs = {
      'darwin-arm64': { core: { id: 'e-old', url: 'https://example.invalid/a.tar', sha256: 'b'.repeat(64), size: 9 }, memory: null }
    }
    lock.server = { 'linux-x64': { url: 'https://example.invalid/server-linux-x64.tar.zst', sha256: 'c'.repeat(64), size: 9, coreId: 'e-old' } }
    fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2) + '\n')
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  it('bump writes versions and puts placeholder pins back (unpinned for the app)', async () => {
    bump(lockPath, { engineTag: 'v0.24.0', engineCommit: 'abc1234def', hindsightVersion: '0.10.0' })
    const out = parseLock(JSON.parse(fs.readFileSync(lockPath, 'utf8')))
    expect(out.hermes).toEqual({ tag: 'v0.24.0', commit: 'abc1234def' })
    expect(out.hindsight.version).toBe('0.10.0')
    const { packFor } = await import('../../src/main/engine/lock')
    for (const k of ['core', 'memory', 'memory-local']) expect(packFor(out, k, 'darwin', 'arm64')).toBeNull()
    expect(out.packs['darwin-arm64']?.core.id).toBe('e-0.24.0-core-unpinned')
    expect(out.python).toEqual({ hermes: '3.14', hindsight: '3.12' })
    // The server packs carry the old engine: unpinned.
    expect(out.server).toBeUndefined()
  })

  it('bump refuses a non-hex commit', () => {
    const before = fs.readFileSync(lockPath)
    expect(() => bump(lockPath, { engineTag: 'v0.24.0', engineCommit: 'not-hex!', hindsightVersion: '0.10.0' })).toThrow()
    expect(() => bump(lockPath, { engineTag: '', engineCommit: 'abc1234', hindsightVersion: '0.10.0' })).toThrow()
    expect(fs.readFileSync(lockPath).equals(before)).toBe(true)
  })
})
