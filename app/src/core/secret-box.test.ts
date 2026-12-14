// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { decodeError } from '../shared/i18n/errors'
import { fileSecretBox } from './secret-box'

const dirs: string[] = []
function tmp(): string {
  const d = fs.mkdtempSync(join(os.tmpdir(), 'secret-box-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

describe('fileSecretBox', () => {
  it('round-trips', () => {
    const box = fileSecretBox(join(tmp(), 'secret.key'))
    const sealed = box.seal('árvíztűrő token ✓')
    expect(sealed.subarray(0, 2).toString()).toBe('v1')
    expect(box.open(sealed)).toBe('árvíztűrő token ✓')
    // A second box on the same key file opens it too.
    expect(fileSecretBox(join(dirs[0], 'secret.key')).open(sealed)).toBe('árvíztűrő token ✓')
  })

  it('creates the key 0600', () => {
    const key = join(tmp(), 'nested', 'secret.key')
    fileSecretBox(key)
    const st = fs.statSync(key)
    expect(st.mode & 0o777).toBe(0o600)
    expect(st.size).toBe(32)
  })

  it('refuses a 0644 key file', () => {
    const key = join(tmp(), 'secret.key')
    fs.writeFileSync(key, Buffer.alloc(32, 1), { mode: 0o644 })
    fs.chmodSync(key, 0o644)
    let err: unknown
    try {
      fileSecretBox(key)
    } catch (e) {
      err = e
    }
    expect(decodeError(err)?.code).toBe('homebase.keyFileMode')
  })

  it('refuses a key file of the wrong size', () => {
    const key = join(tmp(), 'secret.key')
    fs.writeFileSync(key, Buffer.alloc(16, 1), { mode: 0o600 })
    expect(() => fileSecretBox(key)).toThrow()
  })

  it('a tampered byte fails to open', () => {
    const box = fileSecretBox(join(tmp(), 'secret.key'))
    const sealed = box.seal('secret')
    for (const at of [2, 14, 30, sealed.length - 1]) {
      const bad = Buffer.from(sealed)
      bad[at] ^= 0x01
      expect(() => box.open(bad)).toThrow()
    }
    expect(() => box.open(Buffer.from('v2' + sealed.subarray(2).toString('latin1'), 'latin1'))).toThrow()
  })

  it('two seals of the same text differ', () => {
    const box = fileSecretBox(join(tmp(), 'secret.key'))
    expect(box.seal('same').equals(box.seal('same'))).toBe(false)
  })
})
