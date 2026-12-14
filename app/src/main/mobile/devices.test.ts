import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import type { StateFile } from '../state-file'
import { DeviceStore } from './devices'

function fakeFile(): StateFile & { json: () => string } {
  let data: unknown = null
  return {
    read: <T>(fallback: T): T => (data === null ? fallback : (JSON.parse(JSON.stringify(data)) as T)),
    write: (v: unknown) => { data = JSON.parse(JSON.stringify(v)) },
    json: () => JSON.stringify(data)
  } as unknown as StateFile & { json: () => string }
}

function setup() {
  const clock = { t: 1_000_000 }
  const file = fakeFile()
  const store = new DeviceStore(file, () => clock.t)
  return { clock, file, store }
}

describe('DeviceStore', () => {
  it('a fresh code exchanges once for a token that verifies', () => {
    const { store } = setup()
    const { code } = store.startPairing()
    const res = store.exchange(code, 'iPhone')
    expect(res).not.toBeNull()
    expect(store.verify(res!.token)?.id).toBe(res!.deviceId)
    expect(store.exchange(code, 'iPhone')).toBeNull()
  })

  it('accepts lowercase codes with hyphen or space', () => {
    const { store } = setup()
    const { code } = store.startPairing()
    const typed = `${code.slice(0, 4)}-${code.slice(4)}`.toLowerCase()
    expect(store.exchange(typed, 'x')).not.toBeNull()
  })

  it('codes expire after 5 minutes', () => {
    const { store, clock } = setup()
    const { code } = store.startPairing()
    clock.t += 300_001
    expect(store.exchange(code, 'x')).toBeNull()
    expect(store.pendingCode()).toBeNull()
  })

  it('five wrong codes invalidate the pending one', () => {
    const { store } = setup()
    const { code } = store.startPairing()
    for (let i = 0; i < 5; i++) expect(store.exchange('WRONG000', 'x')).toBeNull()
    expect(store.exchange(code, 'x')).toBeNull()
    expect(store.pendingCode()).toBeNull()
  })

  it('wrong key pairings do not kill the code until 10 000 of them (each source has its own budget on the bridge)', () => {
    const { store } = setup()
    const key = { name: 'x', kind: 'phone', alg: 'ed25519', publicKey: Buffer.alloc(32, 9).toString('base64url') }
    const { code } = store.startPairing()
    for (let i = 0; i < 9_999; i++) expect(store.exchangeKey('WRONG000', key).ok).toBe(false)
    expect(store.pendingCode()?.code).toBe(code)
    expect(store.exchangeKey('WRONG000', key)).toEqual({ ok: false, failures: 10_000 })
    expect(store.exchangeKey(code, key).ok).toBe(false)
    const again = store.startPairing().code
    expect(store.exchangeKey(again, key).ok).toBe(true)
  })

  it('starting a new pairing replaces the pending code', () => {
    const { store } = setup()
    const a = store.startPairing().code
    const b = store.startPairing().code
    if (a !== b) expect(store.exchange(a, 'x')).toBeNull()
    expect(store.exchange(b, 'x')).not.toBeNull()
  })

  it('only the hash is persisted', () => {
    const { store, file } = setup()
    const { code } = store.startPairing()
    const { token } = store.exchange(code, 'iPhone')!
    const json = file.json()
    expect(json).not.toContain(token)
    expect(json).toContain(createHash('sha256').update(token).digest('hex'))
  })

  it('revoke removes the device and emits revoked', () => {
    const { store } = setup()
    const { code } = store.startPairing()
    const { token, deviceId } = store.exchange(code, 'iPhone')!
    const spy = vi.fn()
    store.on('revoked', spy)
    store.revoke(deviceId)
    expect(spy).toHaveBeenCalledWith(deviceId)
    expect(store.verify(token)).toBeNull()
    expect(store.list()).toEqual([])
  })

  it('list never exposes the token hash', () => {
    const { store } = setup()
    store.exchange(store.startPairing().code, 'iPhone')
    expect(store.list()[0]).not.toHaveProperty('tokenHash')
    expect(store.list()[0].name).toBe('iPhone')
  })

  it('verify updates lastSeenAt at most once per minute', () => {
    const { store, clock } = setup()
    const { token, deviceId } = store.exchange(store.startPairing().code, 'x')!
    const created = clock.t
    clock.t += 30_000
    store.verify(token)
    expect(store.list().find((d) => d.id === deviceId)!.lastSeenAt).toBe(created)
    clock.t += 31_000
    store.verify(token)
    expect(store.list().find((d) => d.id === deviceId)!.lastSeenAt).toBe(clock.t)
  })

  it('verify rejects unknown and empty tokens', () => {
    const { store } = setup()
    expect(store.verify('nope')).toBeNull()
    expect(store.verify('')).toBeNull()
  })

  it('codes use the Crockford alphabet and are 8 chars', () => {
    const { store } = setup()
    for (let i = 0; i < 50; i++) expect(store.startPairing().code).toMatch(/^[0-9A-HJKMNP-TV-Z]{8}$/)
  })

  it('devices survive a reload', () => {
    const { file, clock, store } = setup()
    const { token } = store.exchange(store.startPairing().code, 'x')!
    expect(new DeviceStore(file, () => clock.t).verify(token)).not.toBeNull()
  })

  describe('push subscription', () => {
    const sub = { endpoint: 'https://web.push.apple.com/abc', keys: { p256dh: 'BNc', auth: 'tBH' } }
    const pair = (store: DeviceStore, name = 'iPhone') => store.exchange(store.startPairing().code, name)!.deviceId

    it('setPush persists the subscription and pushTargets lists it', () => {
      const { store, file, clock } = setup()
      const id = pair(store)
      expect(store.setPush(id, sub)).toBe(true)
      expect(new DeviceStore(file, () => clock.t).pushTargets()).toEqual([{ id, push: sub }])
    })

    it('setPush(id, null) removes it', () => {
      const { store } = setup()
      const id = pair(store)
      store.setPush(id, sub)
      expect(store.list()[0].pushEnabled).toBe(true)
      store.setPush(id, null)
      expect(store.pushTargets()).toEqual([])
      expect(store.list()[0].pushEnabled).toBe(false)
    })

    it("emits 'changed' on pairing, push on/off and revoke, not on a no-op or lastSeen", () => {
      const { store, clock } = setup()
      const changed = vi.fn()
      store.on('changed', changed)
      const code = store.startPairing().code
      const ex = store.exchange(code, 'iPhone')!
      expect(changed).toHaveBeenCalledTimes(1)
      store.setPush(ex.deviceId, sub)
      expect(changed).toHaveBeenCalledTimes(2)
      store.setPush(ex.deviceId, sub)
      expect(changed).toHaveBeenCalledTimes(2)
      clock.t += 120_000
      store.verify(ex.token)
      expect(changed).toHaveBeenCalledTimes(2)
      store.setPush(ex.deviceId, null)
      expect(changed).toHaveBeenCalledTimes(3)
      store.revoke(ex.deviceId)
      expect(changed).toHaveBeenCalledTimes(4)
    })

    it('list never exposes the subscription', () => {
      const { store } = setup()
      store.setPush(pair(store), sub)
      expect(JSON.stringify(store.list())).not.toContain(sub.endpoint)
    })

    it('revoke drops the subscription with the device', () => {
      const { store, file } = setup()
      const id = pair(store)
      store.setPush(id, sub)
      store.revoke(id)
      expect(store.pushTargets()).toEqual([])
      expect(file.json()).not.toContain(sub.endpoint)
    })

    it('the same endpoint moves to the newest device', () => {
      const { store } = setup()
      const a = pair(store, 'a')
      const b = pair(store, 'b')
      store.setPush(a, sub)
      store.setPush(b, sub)
      expect(store.pushTargets()).toEqual([{ id: b, push: sub }])
    })

    it('a stored invalid push is dropped on load', () => {
      const file = fakeFile()
      file.write({ devices: [{ id: 'd', name: 'n', tokenHash: 'ab', createdAt: 1, lastSeenAt: 1, push: { endpoint: 'http://x' } }] })
      const store = new DeviceStore(file)
      expect(store.list()).toHaveLength(1)
      expect(store.pushTargets()).toEqual([])
    })

    it('setPush on an unknown id returns false and writes nothing', () => {
      const file = fakeFile()
      const write = vi.spyOn(file, 'write')
      const store = new DeviceStore(file)
      expect(store.setPush('nope', sub)).toBe(false)
      expect(write).not.toHaveBeenCalled()
    })
  })
})
