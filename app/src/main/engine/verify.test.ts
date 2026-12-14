// @vitest-environment node
import { describe, it, expect, beforeEach } from 'vitest'
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import fs from 'node:fs'
import { join } from 'node:path'
import { decodeError } from '../../shared/i18n/errors'
import { sha256File, verifyPackSignature } from './verify'
import { ENGINE_RELEASE_PUBLIC_KEY, requireReleaseKey } from './release-key'
import { isolateHome } from './fixtures'

const keypair = () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return { pem: publicKey.export({ type: 'spki', format: 'pem' }).toString(), privateKey }
}

describe('pack verification', () => {
  let HOME: string
  beforeEach(() => {
    HOME = isolateHome()
  })

  it('sha256File matches crypto.createHash on the same bytes', async () => {
    const bytes = randomBytes(300_000)
    const f = join(HOME, 'a file.bin')
    fs.writeFileSync(f, bytes)
    expect(await sha256File(f)).toBe(createHash('sha256').update(bytes).digest('hex'))
  })

  it('verifyPackSignature accepts the right key and rejects a flipped bit / another key', () => {
    const k = keypair()
    const other = keypair()
    const hex = createHash('sha256').update('pack').digest('hex')
    const sig = sign(null, Buffer.from(hex, 'hex'), k.privateKey)
    expect(verifyPackSignature(hex, sig.toString('base64'), k.pem)).toBe(true)
    const flipped = Buffer.from(sig)
    flipped[0] ^= 1
    expect(verifyPackSignature(hex, flipped.toString('base64'), k.pem)).toBe(false)
    expect(verifyPackSignature(hex, sig.toString('base64'), other.pem)).toBe(false)
    const otherHex = createHash('sha256').update('pack2').digest('hex')
    expect(verifyPackSignature(otherHex, sig.toString('base64'), k.pem)).toBe(false)
    expect(verifyPackSignature('zz', sig.toString('base64'), k.pem)).toBe(false)
    expect(verifyPackSignature(hex, sig.toString('base64'), 'not a key')).toBe(false)
  })

  it('the pinned release key is an ed25519 key, and requiring none refuses', () => {
    expect(requireReleaseKey(ENGINE_RELEASE_PUBLIC_KEY)).toBe(ENGINE_RELEASE_PUBLIC_KEY)
    let code: string | null = null
    try {
      requireReleaseKey(null)
    } catch (e) {
      code = decodeError(e)?.code ?? null
    }
    expect(code).toBe('engine.noReleaseKey')
    const k = keypair()
    expect(requireReleaseKey(k.pem)).toBe(k.pem)
  })

  it('requireReleaseKey refuses a key that is not an ed25519 public key', () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey.export({ type: 'spki', format: 'pem' }).toString()
    for (const bad of ['PEM', '', rsa]) {
      let code: string | null = null
      try {
        requireReleaseKey(bad)
      } catch (e) {
        code = decodeError(e)?.code ?? null
      }
      expect(code, bad.slice(0, 20)).toBe('engine.noReleaseKey')
    }
  })
})
