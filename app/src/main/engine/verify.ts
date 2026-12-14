import { createHash, createPublicKey, verify } from 'node:crypto'
import fs from 'node:fs'

/** Hex sha256 of a file, streamed. */
export function sha256File(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256')
    fs.createReadStream(path)
      .on('error', reject)
      .on('data', (c) => h.update(c))
      .on('end', () => resolve(h.digest('hex')))
  })
}

/** True when `sigBase64` is an ed25519 signature by `publicKeyPem` over the 32 raw bytes of `sha256Hex`. */
export function verifyPackSignature(sha256Hex: string, sigBase64: string, publicKeyPem: string): boolean {
  if (!/^[0-9a-f]{64}$/i.test(sha256Hex)) return false
  try {
    const key = createPublicKey(publicKeyPem)
    if (key.asymmetricKeyType !== 'ed25519') return false
    return verify(null, Buffer.from(sha256Hex, 'hex'), key, Buffer.from(sigBase64.trim(), 'base64'))
  } catch {
    return false
  }
}
