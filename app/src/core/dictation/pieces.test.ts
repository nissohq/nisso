// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { PIECE_SECONDS, pieces } from './pieces'

const RATE = 16_000
const MAX = PIECE_SECONDS * RATE

/** Loud sound with no two equal neighbours, so that a lost or doubled sample shows. */
const loud = (seconds: number): Float32Array => Float32Array.from({ length: seconds * RATE }, (_, i) => (i % 2 ? 0.5 : -0.5) + (i % 997) / 10_000)

describe('pieces', () => {
  it('nothing is lost or doubled', () => {
    const sound = loud(61.3)
    expect(Buffer.from(Float32Array.from(pieces(sound).flatMap((p) => [...p])).buffer).equals(Buffer.from(sound.buffer))).toBe(true)
  })

  it('none is longer than 15 s', () => {
    for (const s of [15.1, 31, 300]) for (const p of pieces(loud(s))) expect(p.length).toBeLessThanOrEqual(MAX)
  })

  it('the cut falls into the pause', () => {
    const sound = loud(20)
    sound.fill(0, 11 * RATE, 11.4 * RATE)
    const [first, second, ...rest] = pieces(sound)
    expect(rest).toEqual([])
    expect(first.length).toBeGreaterThan(11 * RATE)
    expect(first.length).toBeLessThan(11.4 * RATE)
    expect(first.length + second.length).toBe(sound.length)
  })

  it('a pause in the first 60 % of a piece is not used', () => {
    const sound = loud(20)
    sound.fill(0, 5 * RATE, 5.4 * RATE)
    expect(pieces(sound)[0].length).toBeGreaterThanOrEqual(0.6 * MAX)
  })

  it('short sound stays whole', () => {
    const sound = loud(15)
    expect(pieces(sound)).toEqual([sound])
    expect(pieces(new Float32Array(0))).toEqual([])
  })
})
