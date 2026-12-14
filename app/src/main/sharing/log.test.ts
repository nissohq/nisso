// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { freezeStateFiles } from '../state-file'
import { SharingLog } from './log'

const DAY = 24 * 60 * 60 * 1000
let dir: string
let t: number
const file = () => join(dir, 'sharing-log.jsonl')
const lines = () => fs.readFileSync(file(), 'utf8').trim().split('\n')
const make = () => new SharingLog(dir, () => t)

beforeEach(() => {
  dir = fs.mkdtempSync(join(os.tmpdir(), 'sharing-log-'))
  t = 1_000 * DAY
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('SharingLog', () => {
  it('gives a guest’s rows, newest first, and nobody else’s', () => {
    const log = make()
    log.add({ guest: 'a', share: null, kind: 'join', detail: 'MacBook' })
    log.add({ guest: 'b', share: null, kind: 'join', detail: 'iMac' })
    t += 5
    log.add({ guest: 'a', share: 's1', kind: 'tool', detail: 'read_file' })
    expect(make().read('a')).toEqual([
      { at: t, share: 's1', kind: 'tool', detail: 'read_file' },
      { at: t - 5, share: null, kind: 'join', detail: 'MacBook' }
    ])
    expect(fs.statSync(file()).mode & 0o777).toBe(0o600)
  })
  it('pages, and loses no row of the same moment', () => {
    const log = make()
    for (let i = 0; i < 250; i++) {
      log.add({ guest: 'a', share: null, kind: 'tool', detail: String(i) })
      if (i % 7 === 0) t++
    }
    const seen: string[] = []
    let before: number | undefined
    for (let page = log.read('a'); page.length > 0; page = log.read('a', before)) {
      seen.push(...page.map((r) => r.detail))
      before = page.at(-1)!.at
    }
    expect(seen).toEqual(Array.from({ length: 250 }, (_, i) => String(249 - i)))
  })
  it('one row is one short line, whatever its detail', () => {
    make().add({ guest: 'a', share: null, kind: 'refused', detail: 'x\ny'.repeat(1000) })
    expect(lines()).toHaveLength(1)
    expect(make().read('a')[0].detail.length).toBeLessThanOrEqual(300)
  })
  it('skips a line that was cut off', () => {
    const log = make()
    log.add({ guest: 'a', share: null, kind: 'join', detail: '' })
    fs.appendFileSync(file(), '{"at":1,"gue\n')
    expect(log.read('a')).toHaveLength(1)
  })
  it('keeps 90 days: pruned at start and daily', () => {
    vi.useFakeTimers()
    const log = make()
    log.add({ guest: 'a', share: null, kind: 'join', detail: 'old' })
    t += 89 * DAY
    log.add({ guest: 'a', share: null, kind: 'tool', detail: 'new' })
    log.start()
    expect(lines()).toHaveLength(2)
    t += 2 * DAY
    vi.advanceTimersByTime(DAY)
    expect(log.read('a').map((r) => r.detail)).toEqual(['new'])
    expect(lines()).toHaveLength(1)
    expect(fs.statSync(file()).mode & 0o777).toBe(0o600)
    log.stop()
    expect(vi.getTimerCount()).toBe(0)
  })
  it('starting twice makes one timer', () => {
    vi.useFakeTimers()
    const log = make()
    log.start()
    log.start()
    expect(vi.getTimerCount()).toBe(1)
    log.stop()
  })
  it('writes nothing until there is a row, and no timer runs before start', () => {
    vi.useFakeTimers()
    const log = make()
    expect(log.read('a')).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
    log.start()
    log.stop()
    expect(fs.readdirSync(dir)).toEqual([])
  })
  it('a last line that was cut off does not swallow the next row', () => {
    make().add({ guest: 'a', share: null, kind: 'join', detail: 'one' })
    fs.appendFileSync(file(), '{"at":1,"gue')
    make().add({ guest: 'a', share: null, kind: 'join', detail: 'two' })
    expect(make().read('a').map((r) => r.detail)).toEqual(['two', 'one'])
  })
  it('stays under 5 MB, without the oldest', () => {
    const MB = 1024 * 1024
    const row = (n: number) => `${JSON.stringify({ at: t, guest: 'a', share: null, kind: 'tool', detail: `${n} ${'é'.repeat(500)}` })}\n`
    fs.writeFileSync(file(), Array.from({ length: 6_000 }, (_, i) => row(i)).join(''))
    const log = make()
    log.add({ guest: 'a', share: null, kind: 'join', detail: 'last' })
    const { size } = fs.statSync(file())
    expect(size).toBeLessThanOrEqual(5 * MB)
    expect(size).toBeGreaterThan(3 * MB)
    expect(log.read('a')[0].detail).toBe('last')
    expect(lines()[0]).not.toContain('"0 ')
    expect(lines().at(-2)).toContain('"5999 ')
  })
  it('one guest’s rows push out nobody else’s', () => {
    const row = (guest: string, n: number) => `${JSON.stringify({ at: t, guest, share: null, kind: 'tool', detail: `${n} ${'é'.repeat(500)}` })}\n`
    fs.writeFileSync(file(), [row('b', 0), ...Array.from({ length: 6_000 }, (_, i) => row('a', i)), row('b', 1)].join(''))
    const log = make()
    log.add({ guest: 'b', share: null, kind: 'join', detail: 'last' })
    expect(fs.statSync(file()).size).toBeLessThan(5 * 1024 * 1024)
    expect(log.read('b').map((r) => r.detail[0])).toEqual(['l', '1', '0'])
    expect(log.read('a')[0].detail).toMatch(/^5999 /)
    expect(lines()[0]).toContain('"0 ')
    expect(lines()[1]).not.toContain('"0 ')
  })
  it('of the tools of a guest only so many a day, and how many more there were', () => {
    const tool = (log: SharingLog, guest: string, n: number) => {
      for (let i = 0; i < n; i++) log.add({ guest, share: 's', kind: 'tool', detail: 'x' })
    }
    const log = make()
    tool(log, 'a', 300)
    const again = make() // the app was restarted
    tool(again, 'a', 250)
    tool(again, 'b', 3)
    again.add({ guest: 'a', share: null, kind: 'suspend', detail: '' })
    expect(lines()).toHaveLength(504)
    expect(again.read('a').slice(0, 2)).toEqual([
      { at: t, share: null, kind: 'tool', detail: '', dropped: 50 },
      { at: t, share: null, kind: 'suspend', detail: '' }
    ])
    expect(again.read('a', t)).toEqual([])
    expect(again.read('b')).toHaveLength(3)
    const at = t
    t += DAY
    tool(again, 'a', 1)
    expect(make().read('a').slice(0, 2)).toEqual([
      { at: t, share: 's', kind: 'tool', detail: 'x' },
      { at, share: null, kind: 'tool', detail: '', dropped: 50 }
    ])
    tool(again, 'a', 501)
    again.stop()
    expect(make().read('a')[0]).toMatchObject({ dropped: 2 })
  })
  it('never fails its caller, and is silent during a move', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const thaw = freezeStateFiles([join(dir, 'prefs.json')])
    make().add({ guest: 'a', share: null, kind: 'join', detail: '' })
    thaw()
    expect(fs.readdirSync(dir)).toEqual([])
    fs.mkdirSync(file())
    make().add({ guest: 'a', share: null, kind: 'join', detail: '' })
    make().start()
    expect(() => make().read('a')).toThrow()
  })
})
