// @vitest-environment node
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { packFor, parseLock } from '../../src/main/engine/lock'
import { pinPacks } from './pin-packs.mjs'

const BUNDLED = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'engine.lock.json')
const sha = (s) => createHash('sha256').update(s).digest('hex')

describe('pin-packs (release pinning)', () => {
  let dir
  let lockPath
  beforeEach(() => {
    dir = fs.mkdtempSync(join(os.tmpdir(), 'pin-packs-'))
    lockPath = join(dir, 'engine.lock.json')
    fs.copyFileSync(BUNDLED, lockPath)
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  it('the bundled lock pins every kind for real: the release repo over https', () => {
    const lock = parseLock(JSON.parse(fs.readFileSync(BUNDLED, 'utf8')))
    for (const k of ['core', 'memory', 'memory-local']) {
      const ref = packFor(lock, k, 'darwin', 'arm64')
      expect(ref?.url).toMatch(/^https:\/\/github\.com\/nissohq\/nisso-releases\/releases\/download\//)
      expect(ref?.sha256).toMatch(/^[0-9a-f]{64}$/)
    }
  })

  it('pins core, memory and memory-local from the pack files: id, sha256 and size from the file, https url', () => {
    const packs = join(dir, 'packs')
    fs.mkdirSync(packs)
    for (const [k, body] of [['core', 'core-bytes'], ['memory', 'mem'], ['memory-local', 'local!']]) fs.writeFileSync(join(packs, `engine-darwin-arm64-${k}.tar.xz`), body)
    fs.writeFileSync(join(packs, 'engine-darwin-arm64-core.tar.xz.sha256'), `${sha('core-bytes')}  engine-darwin-arm64-core.tar.xz\n`)
    pinPacks(lockPath, { dir: packs, baseUrl: 'https://example.com/rel/engine-v1', packId: (f) => `e-1-${f.match(/arm64-(.+)\.tar\.xz$/)[1]}-1` })
    const lock = parseLock(JSON.parse(fs.readFileSync(lockPath, 'utf8')))
    expect(packFor(lock, 'core', 'darwin', 'arm64')).toEqual({ id: 'e-1-core-1', url: 'https://example.com/rel/engine-v1/engine-darwin-arm64-core.tar.xz', sha256: sha('core-bytes'), size: 10 })
    expect(packFor(lock, 'memory-local', 'darwin', 'arm64')).toEqual({ id: 'e-1-memory-local-1', url: 'https://example.com/rel/engine-v1/engine-darwin-arm64-memory-local.tar.xz', sha256: sha('local!'), size: 6 })
    expect(packFor(lock, 'memory', 'darwin', 'arm64')?.size).toBe(3)
  })

  it('refuses a missing core, a non-https url and a sidecar that disagrees; the lock stays unchanged', () => {
    const before = fs.readFileSync(lockPath)
    const packs = join(dir, 'packs')
    fs.mkdirSync(packs)
    expect(() => pinPacks(lockPath, { dir: packs, baseUrl: 'https://x.com/', packId: () => 'e-1' })).toThrow(/no core/)
    fs.writeFileSync(join(packs, 'engine-darwin-arm64-core.tar.xz'), 'abc')
    expect(() => pinPacks(lockPath, { dir: packs, baseUrl: 'http://x.com/', packId: () => 'e-1' })).toThrow(/https/)
    fs.writeFileSync(join(packs, 'engine-darwin-arm64-core.tar.xz.sha256'), `${'b'.repeat(64)}  x\n`)
    expect(() => pinPacks(lockPath, { dir: packs, baseUrl: 'https://x.com/', packId: () => 'e-1' })).toThrow(/does not match/)
    expect(fs.readFileSync(lockPath).equals(before)).toBe(true)
  })
})
