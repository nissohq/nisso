import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import { dirname } from 'node:path'
import { LocalizedError } from '../shared/i18n/errors'
import type { SecretBox } from './host'

const KEY_BYTES = 32
const IV_BYTES = 12
const TAG_BYTES = 16
const VERSION = Buffer.from('v1')

/** Reads the key, creating it (0600, in a 0700 dir) when missing; refuses a key readable by group or others. */
function loadKey(keyFile: string): Buffer {
  if (!fs.existsSync(keyFile)) {
    fs.mkdirSync(dirname(keyFile), { recursive: true, mode: 0o700 })
    try {
      fs.writeFileSync(keyFile, randomBytes(KEY_BYTES), { mode: 0o600, flag: 'wx' })
    } catch (e) {
      // Another process created it first: use theirs.
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    }
  }
  const st = fs.statSync(keyFile)
  if ((st.mode & 0o077) !== 0) throw new LocalizedError('homebase.keyFileMode', { path: keyFile })
  const key = fs.readFileSync(keyFile)
  if (key.length !== KEY_BYTES) throw new LocalizedError('homebase.keyFileInvalid', { path: keyFile })
  return key
}

/**
 * AES-256-GCM over a 32-byte key file (the server's stand-in for the Mac's `safeStorage`). The sealed layout is
 * `"v1" | iv(12) | tag(16) | ciphertext`. Opening a tampered or foreign box throws.
 */
export function fileSecretBox(keyFile: string): SecretBox {
  const key = loadKey(keyFile)
  return {
    seal(plain) {
      const iv = randomBytes(IV_BYTES)
      const c = createCipheriv('aes-256-gcm', key, iv)
      const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()])
      return Buffer.concat([VERSION, iv, c.getAuthTag(), ct])
    },
    open(sealed) {
      if (sealed.length < VERSION.length + IV_BYTES + TAG_BYTES || !sealed.subarray(0, VERSION.length).equals(VERSION)) {
        throw new Error('secret box: unknown format')
      }
      let at = VERSION.length
      const iv = sealed.subarray(at, (at += IV_BYTES))
      const tag = sealed.subarray(at, (at += TAG_BYTES))
      const d = createDecipheriv('aes-256-gcm', key, iv)
      d.setAuthTag(tag)
      return Buffer.concat([d.update(sealed.subarray(at)), d.final()]).toString('utf8')
    }
  }
}
