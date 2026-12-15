// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { generateKeyPairSync, sign, webcrypto } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { authLog, cleanEntry } from './audit'
import { keyIdOf, newMacDeviceKey, signedText, signWithMacKey, verifySignature } from './keys'
import { BLOCK_MS, ipKey, RateLimiter } from './rate-limit'
import { MAX_SESSIONS_PER_DEVICE, SessionStore, SESSION_TTL_MS, type DeviceKeyInfo } from './sessions'
import { scopesFor } from './types'

const ORIGIN = 'https://203.0.113.7:47843'
const DEV = '0123456789abcdef'

function clock(start = 1_000_000) {
  let t = start
  return { now: () => t, add: (ms: number) => void (t += ms) }
}

function store(keys: Map<string, DeviceKeyInfo>, c = clock(), origins = [ORIGIN]) {
  return new SessionStore({ lookup: (id) => keys.get(id) ?? null, origins: () => origins, now: c.now })
}

describe('device keys (§6.2)', () => {
  it('verifies an Ed25519 Mac key signature and refuses a changed text, another key and a bad alg', () => {
    const k = newMacDeviceKey()
    const sig = signWithMacKey(k.privateKey, 'hello')
    expect(verifySignature('ed25519', k.publicKey, 'hello', sig)).toBe(true)
    expect(verifySignature('ed25519', k.publicKey, 'hellO', sig)).toBe(false)
    expect(verifySignature('ed25519', newMacDeviceKey().publicKey, 'hello', sig)).toBe(false)
    expect(verifySignature('p256', k.publicKey, 'hello', sig)).toBe(false)
    expect(verifySignature('rsa' as never, k.publicKey, 'hello', sig)).toBe(false)
    expect(verifySignature('ed25519', 'not base64!', 'hello', sig)).toBe(false)
  })

  it('verifies a WebCrypto P-256 (IEEE P1363) signature, the browser fallback', async () => {
    const kp = (await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify'])) as webcrypto.CryptoKeyPair
    const raw = Buffer.from(await webcrypto.subtle.exportKey('raw', kp.publicKey)).toString('base64url')
    const sig = Buffer.from(await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, Buffer.from('text'))).toString('base64url')
    expect(verifySignature('p256', raw, 'text', sig)).toBe(true)
    expect(verifySignature('p256', raw, 'other', sig)).toBe(false)
  })

  it('verifies a WebCrypto Ed25519 signature', async () => {
    const kp = (await webcrypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify'])) as unknown as webcrypto.CryptoKeyPair
    const raw = Buffer.from(await webcrypto.subtle.exportKey('raw', kp.publicKey)).toString('base64url')
    const sig = Buffer.from(await webcrypto.subtle.sign({ name: 'Ed25519' }, kp.privateKey, Buffer.from('t'))).toString('base64url')
    expect(verifySignature('ed25519', raw, 't', sig)).toBe(true)
  })

  it('scopes follow the kind: only a Mac gets sync and admin (D27)', () => {
    expect(scopesFor('mac').sort()).toEqual(['admin', 'remote', 'sync'])
    expect(scopesFor('phone')).toEqual(['remote'])
    expect(scopesFor('view')).toEqual(['remote'])
  })
})

describe('challenge and session (§6.4)', () => {
  const mac = newMacDeviceKey()
  const keys = new Map<string, DeviceKeyInfo>([[DEV, { alg: 'ed25519', publicKey: mac.publicKey, scopes: scopesFor('mac') }]])
  const signFor = (nonce: string, origin = ORIGIN, id = DEV) => signWithMacKey(mac.privateKey, signedText(origin, id, nonce))

  it('a valid signature over a live nonce opens a 15-minute session with the device scopes', () => {
    const c = clock()
    const s = store(keys, c)
    const { nonce, expiresAt } = s.challenge(DEV)
    expect(expiresAt).toBe(c.now() + 60_000)
    const g = s.session({ deviceId: DEV, nonce, sig: signFor(nonce), origin: ORIGIN })!
    expect(g.scopes.sort()).toEqual(['admin', 'remote', 'sync'])
    expect(g.expiresAt).toBe(c.now() + SESSION_TTL_MS)
    expect(s.verify(g.token)?.deviceId).toBe(DEV)
    c.add(SESSION_TTL_MS - 1)
    expect(s.verify(g.token)).not.toBeNull()
    // Not sliding: it ends 15 minutes after it was made.
    c.add(1)
    expect(s.verify(g.token)).toBeNull()
  })

  it('a replayed nonce is refused (single use, even after a success)', () => {
    const s = store(keys)
    const { nonce } = s.challenge(DEV)
    const sig = signFor(nonce)
    expect(s.session({ deviceId: DEV, nonce, sig, origin: ORIGIN })).not.toBeNull()
    expect(s.session({ deviceId: DEV, nonce, sig, origin: ORIGIN })).toBeNull()
    expect(s.lastRefusal).toBe('nonce')
  })

  it('a wrong try opens nothing and costs the device nothing: only a used nonce is remembered', () => {
    const s = store(keys)
    const { nonce } = s.challenge(DEV)
    expect(s.session({ deviceId: DEV, nonce, sig: signFor('other'), origin: ORIGIN })).toBeNull()
    expect(s.lastRefusal).toBe('signature')
    expect(s.session({ deviceId: DEV, nonce, sig: signFor(nonce), origin: ORIGIN })).not.toBeNull()
    expect(s.session({ deviceId: DEV, nonce, sig: signFor(nonce), origin: ORIGIN })).toBeNull()
  })

  it('an expired challenge is refused (60 s, server clock only)', () => {
    const c = clock()
    const s = store(keys, c)
    const { nonce } = s.challenge(DEV)
    c.add(60_001)
    expect(s.session({ deviceId: DEV, nonce, sig: signFor(nonce), origin: ORIGIN })).toBeNull()
  })

  it('a signature for another origin or another device id is useless here', () => {
    const s = store(keys)
    const a = s.challenge(DEV).nonce
    expect(s.session({ deviceId: DEV, nonce: a, sig: signFor(a, 'https://evil.example'), origin: 'https://evil.example' })).toBeNull()
    expect(s.lastRefusal).toBe('origin')
    const b = s.challenge(DEV).nonce
    // Signed for the right origin but the client claims another one we serve: the text differs.
    expect(store(keys, clock(), [ORIGIN, 'https://x.example']).session({ deviceId: DEV, nonce: b, sig: signFor(b), origin: 'https://x.example' })).toBeNull()
    const n = s.challenge(DEV).nonce
    expect(s.session({ deviceId: 'fedcba9876543210', nonce: n, sig: signFor(n, ORIGIN, 'fedcba9876543210'), origin: ORIGIN })).toBeNull()
  })

  it('an unknown device gets the same challenge shape and the same refusal as a bad signature (D10)', () => {
    const s = store(keys)
    const unknown = s.challenge('ffffffffffffffff')
    const known = s.challenge(DEV)
    expect(Object.keys(unknown).sort()).toEqual(Object.keys(known).sort())
    expect(unknown.nonce).toHaveLength(known.nonce.length)
    expect(s.session({ deviceId: 'ffffffffffffffff', nonce: unknown.nonce, sig: signFor(unknown.nonce, ORIGIN, 'ffffffffffffffff'), origin: ORIGIN })).toBeNull()
    expect(s.session({ deviceId: DEV, nonce: known.nonce, sig: signFor('x'), origin: ORIGIN })).toBeNull()
  })

  it('no key, no session: a device without a key (legacy) or a revoked one never gets in', () => {
    const m = new Map(keys)
    const s = store(m)
    const { nonce } = s.challenge(DEV)
    const g = s.session({ deviceId: DEV, nonce, sig: signFor(nonce), origin: ORIGIN })!
    m.delete(DEV)
    // Revocation takes effect on the next request.
    expect(s.verify(g.token)).toBeNull()
    const n2 = s.challenge(DEV).nonce
    expect(s.session({ deviceId: DEV, nonce: n2, sig: signFor(n2), origin: ORIGIN })).toBeNull()
  })

  it('at most 8 live sessions per device: the oldest goes', () => {
    const s = store(keys)
    const tokens: string[] = []
    for (let i = 0; i < MAX_SESSIONS_PER_DEVICE + 2; i++) {
      const { nonce } = s.challenge(DEV)
      tokens.push(s.session({ deviceId: DEV, nonce, sig: signFor(nonce), origin: ORIGIN })!.token)
    }
    expect(s.verify(tokens[0])).toBeNull()
    expect(s.verify(tokens[1])).toBeNull()
    expect(s.verify(tokens[2])).not.toBeNull()
    expect(s.size()).toBe(MAX_SESSIONS_PER_DEVICE)
  })

  it('a flood of challenges cannot push out a real device\'s nonce; a made-up or changed nonce is refused', () => {
    const s = store(keys)
    const first = s.challenge(DEV).nonce
    for (let i = 0; i < 5000; i++) s.challenge(i % 2 ? DEV : 'aaaaaaaaaaaaaaaa')
    for (const bad of ['', 'x', 'A'.repeat(72), `${first.slice(0, -1)}${first.endsWith('A') ? 'B' : 'A'}`, store(keys).challenge(DEV).nonce]) {
      expect(s.session({ deviceId: DEV, nonce: bad, sig: signFor(bad), origin: ORIGIN }), bad).toBeNull()
      expect(s.lastRefusal).toBe('nonce')
    }
    expect(s.session({ deviceId: DEV, nonce: first, sig: signFor(first), origin: ORIGIN })).not.toBeNull()
    expect(s.session({ deviceId: DEV, nonce: first, sig: signFor(first), origin: ORIGIN })).toBeNull()
  })

  it('dropDevice ends every session and nonce of the device', () => {
    const s = store(keys)
    const { nonce } = s.challenge(DEV)
    const g = s.session({ deviceId: DEV, nonce, sig: signFor(nonce), origin: ORIGIN })!
    const open = s.challenge(DEV).nonce
    s.dropDevice(DEV)
    expect(s.verify(g.token)).toBeNull()
    expect(s.session({ deviceId: DEV, nonce: open, sig: signFor(open), origin: ORIGIN })).toBeNull()
  })

  it('a raw Ed25519 key made outside the helper works too', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const pub = String((publicKey.export({ format: 'jwk' }) as { x: string }).x)
    const m = new Map<string, DeviceKeyInfo>([[DEV, { alg: 'ed25519', publicKey: pub, scopes: ['remote'] }]])
    const s = store(m)
    const { nonce } = s.challenge(DEV)
    const sig = sign(null, Buffer.from(signedText(ORIGIN, DEV, nonce)), privateKey).toString('base64url')
    expect(s.session({ deviceId: DEV, nonce, sig, origin: ORIGIN })?.scopes).toEqual(['remote'])
  })
})

describe('rate limits (§6.8)', () => {
  it('a source is an IPv4 address or an IPv6 /64, however it is written', () => {
    expect(ipKey('203.0.113.7')).toBe('203.0.113.7')
    expect(ipKey('::ffff:203.0.113.7')).toBe('203.0.113.7')
    expect(ipKey('2001:db8:1:2::1')).toBe('2001:db8:1:2::/64')
    expect(ipKey('2001:0DB8:0001:0002:ffff:ffff:ffff:ffff')).toBe('2001:db8:1:2::/64')
    expect(ipKey('2001:db8:1:3::1')).not.toBe(ipKey('2001:db8:1:2::1'))
    expect(ipKey('::1')).toBe('0:0:0:0::/64')
    expect(ipKey('64:ff9b::1.2.3.4')).toBe('64:ff9b:0:0::/64')
  })

  it('counts failures per source only, each rule for itself, and forgets them after the window', () => {
    const c = clock()
    const r = new RateLimiter(c.now)
    for (let i = 0; i < 5; i++) {
      expect(r.over('pair', '1.1.1.1')).toBe(0)
      r.fail('pair', '1.1.1.1')
    }
    expect(r.over('pair', '1.1.1.1')).toBe(300)
    expect(r.over('session', '1.1.1.1')).toBe(0)
    // However many sources fail, the next one is not affected (no overall cap).
    for (let i = 0; i < 2000; i++) for (let k = 0; k < 5; k++) r.fail('pair', `10.0.${i >> 8}.${i & 255}`)
    expect(r.over('pair', '2.2.2.2')).toBe(0)
    c.add(5 * 60_000)
    expect(r.over('pair', '1.1.1.1')).toBe(0)
  })

  it('a whole /64 is blocked as one', () => {
    const r = new RateLimiter(clock().now)
    for (let i = 1; i <= 30; i++) r.failed(`2001:db8:1:2::${i.toString(16)}`)
    expect(r.blocked('2001:db8:1:2:9:9:9:9')).toBeGreaterThan(0)
    expect(r.blocked('2001:db8:1:3::1')).toBe(0)
  })

  it('30 401s in 10 minutes from one IP: 429 on everything for 10 minutes', () => {
    const c = clock()
    const r = new RateLimiter(c.now)
    for (let i = 0; i < 29; i++) expect(r.failed('9.9.9.9')).toBe(false)
    expect(r.blocked('9.9.9.9')).toBe(0)
    expect(r.failed('9.9.9.9')).toBe(true)
    expect(r.blocked('9.9.9.9')).toBe(BLOCK_MS / 1000)
    expect(r.blocked('8.8.8.8')).toBe(0)
    c.add(BLOCK_MS)
    expect(r.blocked('9.9.9.9')).toBe(0)
  })
})

describe('audit log (§6.9)', () => {
  let dir: string
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  it('writes only whitelisted fields: a code, token, nonce or signature never reaches the file', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-'))
    const file = path.join(dir, 'auth-log.jsonl')
    const log = authLog(file, () => 1000)
    const secrets = { code: 'ABCD2345', token: 'tok_SECRET_123', nonce: 'NONCE_SECRET', sig: 'SIG_SECRET' }
    log.append({ event: 'pair.fail', count: 2, ip: '203.0.113.9', ...(secrets as object) } as never)
    log.append({ event: 'session.fail', reason: 'signature', ...(secrets as object) } as never)
    log.append({ event: 'pair', deviceId: '0123456789abcdef', name: 'iPhone', kind: 'phone', reason: `code ${secrets.code}!!` })
    log.append({ event: 'bogus' as never })
    const text = fs.readFileSync(file, 'utf8')
    for (const v of Object.values(secrets)) expect(text).not.toContain(v)
    expect(text.trim().split('\n')).toHaveLength(3)
    expect(log.read(10)[0]).toMatchObject({ event: 'pair', name: 'iPhone', kind: 'phone' })
    expect(cleanEntry({ event: 'revoke', ip: 'not an ip; rm -rf' }, 1)).toEqual({ at: 1, event: 'revoke' })
  })

  it('rotates at the size limit, keeps one old file and drops entries older than 90 days on rotate', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-'))
    const file = path.join(dir, 'auth-log.jsonl')
    let t = 0
    const log = authLog(file, () => t, 150)
    log.append({ event: 'revoke', reason: 'old' })
    t = 91 * 24 * 3600_000
    for (let i = 0; i < 6; i++) log.append({ event: 'session', reason: `n${i}` })
    expect(fs.existsSync(`${file}.1`)).toBe(true)
    const all = log.read(100)
    expect(all.some((e) => e.reason === 'old')).toBe(false)
    expect(all[0].reason).toBe('n5')
  })
})

describe('proving a key that is not on record', () => {
  it('uses the nonce up once proven, and opens no session by itself', () => {
    const c = clock()
    const s = store(new Map(), c)
    const k = newMacDeviceKey()
    const id = keyIdOf(k.publicKey)
    expect(id).toMatch(/^[0-9a-f]{16}$/)
    const proof = (origin = ORIGIN, key = k) => {
      const { nonce } = s.challenge(id)
      return { deviceId: id, nonce, origin, sig: signWithMacKey(key.privateKey, signedText(origin, id, nonce)) }
    }
    const key = () => ({ alg: 'ed25519' as const, publicKey: k.publicKey })
    const p = proof()
    expect(s.prove(p, () => null)).toBe(false)
    expect(s.prove(p, key)).toBe(true)
    expect(s.prove(p, key)).toBe(false)
    expect(s.lastRefusal).toBe('nonce')
    expect(s.prove(proof('https://elsewhere.ts.net'), key)).toBe(false)
    expect(s.lastRefusal).toBe('origin')
    expect(s.prove(proof(ORIGIN, newMacDeviceKey()), key)).toBe(false)
    expect(s.lastRefusal).toBe('signature')
    expect(s.size()).toBe(0)
  })

  it('a session that was granted ends with the device, on review', () => {
    const keys = new Map<string, DeviceKeyInfo>([[DEV, { alg: 'ed25519', publicKey: newMacDeviceKey().publicKey, scopes: [] }]])
    const s = store(keys)
    const { token } = s.grant(DEV, [])
    s.review()
    expect(s.verify(token)?.deviceId).toBe(DEV)
    keys.clear()
    s.review()
    expect(s.size()).toBe(0)
  })
})
