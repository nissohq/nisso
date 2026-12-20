// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { randomBytes } from 'node:crypto'
import { DEAD_TICKETS_PER_SOURCE, DEAD_TICKETS_TOTAL, createDeadTicketMemory } from './dead-tickets'

const MIN = 60_000
const ticket = () => randomBytes(32).toString('base64url')

describe('dead ticket memory', () => {
  it('40 per source, 50,000 in all', () => {
    expect(DEAD_TICKETS_PER_SOURCE).toBe(40)
    expect(DEAD_TICKETS_TOTAL).toBe(50_000)
  })

  it('one dead ticket is a new guess once per source per hour', () => {
    let t = 0
    const m = createDeadTicketMemory({ now: () => t })
    const dead = ticket()
    expect(m.newGuess('a', dead)).toBe(true)
    for (let i = 0; i < 50; i++) expect(m.newGuess('a', dead)).toBe(false)
    // Another source guesses for itself.
    expect(m.newGuess('b', dead)).toBe(true)
    t = 60 * MIN
    expect(m.newGuess('a', dead)).toBe(true)
  })

  it('30 different tickets are 30 new guesses', () => {
    const m = createDeadTicketMemory({})
    expect(Array.from({ length: 30 }, () => m.newGuess('a', ticket())).every(Boolean)).toBe(true)
  })

  it('the per-source set stays at 40 or fewer', () => {
    const m = createDeadTicketMemory({})
    const first = ticket()
    m.newGuess('a', first)
    for (let i = 0; i < 500; i++) {
      m.newGuess('a', ticket())
      expect(m.sizeOf('a')).toBeLessThanOrEqual(40)
    }
    expect(m.sizeOf('a')).toBe(40)
    expect(m.size()).toBe(40)
    // The oldest went.
    expect(m.newGuess('a', first)).toBe(true)
  })

  it('a flood of many sources with distinct tickets never holds more than 50,000 entries', () => {
    let t = 0
    const m = createDeadTicketMemory({ now: () => t })
    for (let s = 0; s < 30_000; s++) {
      for (let i = 0; i < 3; i++) m.newGuess(`src-${s}`, ticket())
      if (s % 1000 === 0) expect(m.size()).toBeLessThanOrEqual(50_000)
      t++
    }
    expect(m.size()).toBeLessThanOrEqual(50_000)
    expect(m.size()).toBeGreaterThan(49_000)
    // The oldest sources went first, the newest are kept.
    expect(m.sizeOf('src-0')).toBe(0)
    expect(m.sizeOf('src-29999')).toBe(3)
  })

  it('entries older than an hour go, and a source with none left is dropped, when it is touched or at the cap', () => {
    let t = 0
    const m = createDeadTicketMemory({ now: () => t, total: 10 })
    for (let i = 0; i < 5; i++) m.newGuess('old', ticket())
    t = 60 * MIN
    m.newGuess('old', ticket())
    expect(m.sizeOf('old')).toBe(1)
    for (let i = 0; i < 4; i++) m.newGuess('other', ticket())
    t = 2 * 60 * MIN
    // The cap is hit: the sweep first takes what is old (every entry here), before any source has to go.
    for (let i = 0; i < 10; i++) m.newGuess('new', ticket())
    m.newGuess('new2', ticket())
    expect(m.sizeOf('old')).toBe(0)
    expect(m.sizeOf('other')).toBe(0)
    expect(m.sources()).toBeLessThanOrEqual(2)
    expect(m.size()).toBeLessThanOrEqual(10)
  })
})
