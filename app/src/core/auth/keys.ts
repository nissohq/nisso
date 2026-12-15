import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto'
import type { KeyAlg } from './types'

/**
 * Device keys (spec https pairing §6.2): Ed25519, and ECDSA P-256 only for browsers without Ed25519 in WebCrypto.
 * Public keys travel as base64url of the raw key (32 bytes Ed25519, 65 bytes uncompressed P-256); signatures as
 * base64url (Ed25519: 64 bytes; P-256: IEEE P1363 r||s, 64 bytes, as WebCrypto makes them).
 */
export const AUTH_VERSION = 'nisso-auth-v1'

/** The text a device signs to open a session: the version, the origin it believes it talks to, its id, the nonce. */
export function signedText(origin: string, deviceId: string, nonce: string): string {
  return `${AUTH_VERSION}\n${origin}\n${deviceId}\n${nonce}`
}

const B64URL = /^[A-Za-z0-9_-]+$/

function fromB64url(s: string): Buffer | null {
  if (typeof s !== 'string' || !s || s.length > 200 || !B64URL.test(s)) return null
  return Buffer.from(s, 'base64url')
}

/** The public key as a KeyObject, or null when it is not a well-formed key of `alg`. */
export function publicKeyOf(alg: KeyAlg, publicKey: string): KeyObject | null {
  const raw = fromB64url(publicKey)
  if (!raw) return null
  try {
    if (alg === 'ed25519') {
      if (raw.length !== 32) return null
      return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: raw.toString('base64url') }, format: 'jwk' })
    }
    if (alg === 'p256') {
      if (raw.length !== 65 || raw[0] !== 0x04) return null
      return createPublicKey({
        key: { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33).toString('base64url') },
        format: 'jwk'
      })
    }
  } catch {
    return null
  }
  return null
}

export const isKeyAlg = (v: unknown): v is KeyAlg => v === 'ed25519' || v === 'p256'

/** True only for a valid signature of `text` by `publicKey`. Any other algorithm is refused. */
export function verifySignature(alg: KeyAlg, publicKey: string, text: string, sig: string): boolean {
  if (!isKeyAlg(alg)) return false
  const key = publicKeyOf(alg, publicKey)
  const s = fromB64url(sig)
  if (!key || !s || s.length !== 64) return false
  try {
    const data = Buffer.from(text, 'utf8')
    return alg === 'ed25519' ? verify(null, data, key, s) : verify('sha256', data, { key, dsaEncoding: 'ieee-p1363' }, s)
  } catch {
    return false
  }
}

/** A Mac's device key (§6.2): the private half as PKCS#8 DER base64 (sealed by the caller), the public half raw. */
export interface MacDeviceKey {
  alg: 'ed25519'
  publicKey: string
  /** base64 PKCS#8 DER. Sealed with safeStorage together with the sync pairing; never in a plain file, argv or log. */
  privateKey: string
}

export function newMacDeviceKey(): MacDeviceKey {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const jwk = publicKey.export({ format: 'jwk' }) as { x?: string }
  return { alg: 'ed25519', publicKey: String(jwk.x), privateKey: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64') }
}

/** What a key is called where it has no other name: the first 16 hex digits of the SHA-256 of the raw key. */
export function keyIdOf(publicKey: string): string {
  return createHash('sha256').update(Buffer.from(publicKey, 'base64url')).digest('hex').slice(0, 16)
}

/** Signs `text` with a Mac device key's private half; base64url. */
export function signWithMacKey(privateKey: string, text: string): string {
  const key = createPrivateKey({ key: Buffer.from(privateKey, 'base64'), format: 'der', type: 'pkcs8' })
  return sign(null, Buffer.from(text, 'utf8'), key).toString('base64url')
}
