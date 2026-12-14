// @vitest-environment node
import { describe, it, expect, beforeEach } from 'vitest'
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { verifyPackSignature } from './verify'
// The nisse kit's verifier (scripts/engine/verify-pack.mjs) must agree with the app's.
// @ts-expect-error -- plain .mjs script without types
import { verifyPackFile, verifyPackSignature as kitVerify } from '../../../scripts/engine/verify-pack.mjs'
import { isolateHome } from './fixtures'

describe('kit verifier = app verifier (fix wave I2)', () => {
  let HOME: string
  beforeEach(() => {
    HOME = isolateHome()
  })

  it('same answers on good, flipped, wrong-key and malformed input; the file check reads .sha256 and .sig', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const other = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const bytes = randomBytes(200_000)
    const hex = createHash('sha256').update(bytes).digest('hex')
    const sig = sign(null, Buffer.from(hex, 'hex'), privateKey).toString('base64')
    const flipped = Buffer.from(sig, 'base64')
    flipped[3] ^= 1
    for (const [h, s, k] of [[hex, sig, pem], [hex, flipped.toString('base64'), pem], [hex, sig, other], ['zz', sig, pem], [hex, sig, 'not a key']]) {
      expect(kitVerify(h, s, k)).toBe(verifyPackSignature(h, s, k))
    }
    const pack = join(HOME, 'engine pack.tar.xz')
    fs.writeFileSync(pack, bytes)
    fs.writeFileSync(`${pack}.sha256`, `${hex}\n`)
    fs.writeFileSync(`${pack}.sig`, `${sig}\n`)
    expect(verifyPackFile(pack, pem)).toEqual({ ok: true, reason: hex })
    expect(verifyPackFile(pack, other)).toEqual({ ok: false, reason: 'bad signature' })
    fs.writeFileSync(`${pack}.sha256`, `${'0'.repeat(64)}\n`)
    expect(verifyPackFile(pack, pem)).toEqual({ ok: false, reason: 'sha256 mismatch' })
  })

  it('run as a program through a symlinked dir: bad signature exits non-zero, good one prints VERIFIED <sha256>', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const pem = join(HOME, 'pub.pem')
    fs.writeFileSync(pem, publicKey.export({ type: 'spki', format: 'pem' }).toString())
    const bytes = randomBytes(1000)
    const hex = createHash('sha256').update(bytes).digest('hex')
    const pack = join(HOME, 'p.tar.xz')
    fs.writeFileSync(pack, bytes)
    fs.writeFileSync(`${pack}.sha256`, hex)
    const kitDir = join(HOME, 'kit')
    fs.mkdirSync(kitDir)
    const linked = join(HOME, 'kit-link')
    fs.symlinkSync(kitDir, linked)
    fs.copyFileSync(resolve(__dirname, '../../../scripts/engine/verify-pack.mjs'), join(kitDir, 'verify-pack.mjs'))
    const script = join(linked, 'verify-pack.mjs')
    const otherKey = generateKeyPairSync('ed25519').privateKey
    fs.writeFileSync(`${pack}.sig`, sign(null, Buffer.from(hex, 'hex'), otherKey).toString('base64'))
    const bad = spawnSync(process.execPath, [script, pack, pem], { encoding: 'utf8' })
    expect(bad.status).not.toBe(0)
    expect(bad.stdout).not.toContain('VERIFIED')
    fs.writeFileSync(`${pack}.sig`, sign(null, Buffer.from(hex, 'hex'), privateKey).toString('base64'))
    expect(execFileSync(process.execPath, [script, pack, pem], { encoding: 'utf8' }).trim()).toBe(`VERIFIED ${hex}`)
    expect(dirname(script)).toBe(linked)
  })
})
