// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { freezeStateFiles } from '../state-file'
import { GuestSessions } from './guest-sessions'

let dir: string
let t: number
const A = { id: 's1', share: 'a', promptRevision: 1 }
const file = () => join(dir, 'sharing-sessions.json')
const open = () => new GuestSessions(dir, () => t)
const at = (y: number, month: number, d: number, h = 0, min = 0, sec = 0) => new Date(y, month, d, h, min, sec).getTime()

beforeEach(() => {
  dir = fs.mkdtempSync(join(os.tmpdir(), 'guest-sessions-'))
  t = new Date(2026, 5, 10, 12).getTime()
})
afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('whose a conversation is', () => {
  it('is stored with its first message, not before', () => {
    const s = open()
    expect(s.find('s1')).toBeNull()
    s.add(A)
    expect(s.find('s1')).toEqual(A)
    expect(fs.existsSync(file())).toBe(false)
    s.charge(A)
    expect(open().find('s1')).toEqual(A)
    expect(fs.statSync(file()).mode & 0o777).toBe(0o600)
  })
  it('goes on under another id, also after a restart', () => {
    const s = open()
    s.charge(A)
    s.rename('s2', A)
    expect(open().find('s2')).toEqual({ ...A, id: 's2' })
    expect(open().find('s1')).toEqual(A)
  })
  it('a share that is no more takes its own along, and only those', () => {
    const s = open()
    s.charge(A)
    s.add({ ...A, id: 'new' })
    s.charge({ id: 's3', share: 'b', promptRevision: 1 })
    s.forget('a')
    expect([s.find('s1'), s.find('new'), s.used('a')]).toEqual([null, null, 0])
    expect([s.find('s3')?.share, s.used('b')]).toEqual(['b', 1])
  })
  it('only so many of a share wait for a first message', () => {
    const s = open()
    s.add({ ...A, id: 'other', share: 'b' })
    for (let i = 0; i < 20; i++) expect(s.add({ ...A, id: `n${i}` })).toBeNull()
    expect(s.add({ ...A, id: 'last' })).toBe('n0')
    expect([s.find('n0'), s.find('n1')?.id, s.find('other')?.id]).toEqual([null, 'n1', 'other'])
  })
  it.each(['{', '{}', '[]', '{"version":1,"sessions":[{"id":1}],"used":{}}'])('a broken file is an error: %s', (text) => {
    fs.writeFileSync(file(), text)
    const s = open()
    expect(() => s.find('s1')).toThrow('sharing.storeBroken')
    expect(() => s.used('a')).toThrow('sharing.storeBroken')
    expect(() => s.charge(A)).toThrow('sharing.storeBroken')
    expect(fs.readFileSync(file(), 'utf8')).toBe(text)
  })
  it('one that cannot be read, too', () => {
    fs.mkdirSync(file())
    expect(() => open().find('s1')).toThrow('sharing.storeBroken')
    expect(() => open().charge(A)).toThrow('sharing.storeBroken')
  })
})

describe('what is kept', () => {
  it('of each share at most so much, the longest unused goes first', () => {
    const s = open()
    s.charge({ id: 'other', share: 'b', promptRevision: 1 }, 'kb')
    s.charge(A, 'k0')
    const big = JSON.parse(fs.readFileSync(file(), 'utf8'))
    big.sessions = [big.sessions[0], A, ...Array.from({ length: 1999 }, (_, i) => ({ ...A, id: `x${i}` }))]
    big.keys.push(...Array.from({ length: 499 }, (_, i) => ({ hash: `h${i}`, share: 'a', at: t, sent: true })))
    fs.writeFileSync(file(), JSON.stringify(big))
    const u = open()
    u.charge(A, 'k1') // used again
    u.charge({ ...A, id: 'new' }, 'k2')
    expect([u.find('x0'), u.find('s1')?.id, u.find('new')?.id, u.find('x1')?.id, u.find('other')?.id]).toEqual([null, 's1', 'new', 'x1', 'other'])
    expect([u.keyed('k0'), u.keyed('h0'), u.keyed('h1')?.sent, u.keyed('kb')]).toEqual([null, null, true, { hash: 'kb', share: 'b', at: t, sent: false }])
  })
  it('that a message was sent is written with what comes next, or at the end', () => {
    const s = open()
    s.charge(A, 'k')
    const before = fs.readFileSync(file(), 'utf8')
    s.sent('k')
    expect(s.keyed('k')?.sent).toBe(true)
    expect(fs.readFileSync(file(), 'utf8')).toBe(before)
    s.flush()
    expect(open().keyed('k')?.sent).toBe(true)
    s.charge(A, 'k2')
    s.sent('k2')
    s.charge(A)
    expect(open().keyed('k2')?.sent).toBe(true)
  })
})

describe('the daily limit', () => {
  it('counts each share for itself, and survives a restart', () => {
    const s = open()
    s.charge(A)
    s.charge(A)
    expect([s.used('a'), s.used('b'), open().used('a')]).toEqual([2, 0, 2])
    expect(s.used('constructor')).toBe(0)
  })
  it('what came to nothing is given back, unless the day is over', () => {
    const s = open()
    const c = s.charge(A)
    s.refund(c)
    expect(s.used('a')).toBe(0)
    const old = s.charge(A)
    t += 24 * 3600_000
    s.charge(A)
    s.refund(old)
    expect(s.used('a')).toBe(1)
  })
  it('begins again at local midnight', () => {
    const s = open()
    t = at(2026, 5, 10, 23, 59, 59)
    s.charge(A)
    expect(s.used('a')).toBe(1)
    t = at(2026, 5, 11, 0, 0, 0)
    expect(s.used('a')).toBe(0)
    s.charge(A)
    expect(s.used('a')).toBe(1)
  })
  it('also on the days when the clocks change, which have 23 and 25 hours', () => {
    const tz = process.env.TZ
    process.env.TZ = 'Europe/Budapest'
    try {
      for (const [m, d] of [[2, 29], [9, 25]]) {
        const s = new GuestSessions(fs.mkdtempSync(join(dir, 'tz-')), () => t)
        t = at(2026, m, d, 0, 0, 1)
        expect((at(2026, m, d + 1) - at(2026, m, d)) / 3600_000).not.toBe(24)
        s.charge(A)
        t = at(2026, m, d, 23, 59, 59)
        expect(s.used('a')).toBe(1)
        t = at(2026, m, d + 1)
        expect(s.used('a')).toBe(0)
      }
    } finally {
      if (tz === undefined) delete process.env.TZ
      else process.env.TZ = tz
    }
  })
  it('a clock set back over midnight gives nothing back; one that was far off does not stay', () => {
    const s = open()
    t = at(2026, 5, 11, 0, 0, 1)
    s.charge(A)
    t = at(2026, 5, 10, 23, 59, 59)
    expect(s.used('a')).toBe(1)
    s.charge(A)
    t = at(2026, 5, 11, 0, 0, 5)
    expect(s.used('a')).toBe(2)
    t = at(2030, 1, 1)
    s.charge(A)
    t = at(2026, 5, 11, 1)
    expect(s.used('a')).toBe(0)
  })
  it('what cannot be stored is not counted, and says so', () => {
    const s = open()
    s.charge(A)
    const thaw = freezeStateFiles([`${dir}/`])
    try {
      expect(() => s.charge(A)).toThrow('sharing.moving')
      expect(s.used('a')).toBe(1)
    } finally {
      thaw()
    }
  })
})
