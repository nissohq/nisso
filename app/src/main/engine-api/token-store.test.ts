// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TokenStore, type Tokens } from './token-store'

const fakeCrypto = {
  encrypt: (s: string) => Buffer.from(s, 'utf8').reverse(),
  decrypt: (b: Buffer) => Buffer.from(b).reverse().toString('utf8')
}
const tokens: Tokens = {
  accessToken: 'ACCESS-SECRET-123',
  refreshToken: 'refresh-xyz',
  expiresAt: 1800000000,
  provider: 'basic',
  userId: 'u1'
}
let dir: string
let file: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'tok-')); file = join(dir, 'tokens.bin') })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

describe('TokenStore', () => {
  it('round-trips through crypto', () => {
    const s = new TokenStore(file, fakeCrypto)
    s.save(tokens)
    expect(new TokenStore(file, fakeCrypto).load()).toEqual(tokens)
  })
  it('load returns null for missing or corrupt file', () => {
    const s = new TokenStore(file, fakeCrypto)
    expect(s.load()).toBeNull()
    writeFileSync(file, Buffer.from('garbage'))
    expect(s.load()).toBeNull()
    const throwing = new TokenStore(file, { encrypt: fakeCrypto.encrypt, decrypt: () => { throw new Error('x') } })
    expect(throwing.load()).toBeNull()
  })
  it('file content is not plaintext', () => {
    new TokenStore(file, fakeCrypto).save(tokens)
    expect(readFileSync(file).toString('utf8')).not.toContain('ACCESS-SECRET-123')
  })
  it('clear removes the file', () => {
    const s = new TokenStore(file, fakeCrypto)
    s.save(tokens)
    s.clear()
    expect(existsSync(file)).toBe(false)
    expect(() => s.clear()).not.toThrow()
  })
})
