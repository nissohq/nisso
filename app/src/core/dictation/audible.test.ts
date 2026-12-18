// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { audible } from './audible'

const tone = (n: number, level: number): Float32Array => Float32Array.from({ length: n }, (_, i) => level * Math.sin(i / 5))

describe('audible', () => {
  it('nothing for silence and for noise too faint to be speech, whatever the length', () => {
    for (const n of [0, 1, 4800, 240_000]) {
      expect(audible(new Float32Array(n))).toBeNull()
      expect(audible(tone(n, 0.0005))).toBeNull()
    }
  })

  it('one quiet syllable in long silence is heard', () => {
    const piece = new Float32Array(240_000)
    piece.set(tone(1600, 0.005), 100_300)
    expect(audible(piece)).toBe(piece)
  })

  it('short sound gets silence around it, up to 3 s', () => {
    const piece = tone(4800, 0.5)
    const out = audible(piece)!
    expect(out).toHaveLength(48_000)
    expect(out.subarray(8000, 12_800)).toEqual(piece)
    expect([...out.subarray(0, 8000), ...out.subarray(12_800)].every((v) => v === 0)).toBe(true)
  })

  it('it still fits when there is less than the usual silence to add', () => {
    const piece = tone(46_000, 0.5)
    const out = audible(piece)!
    expect(out).toHaveLength(48_000)
    expect(out.subarray(2000)).toEqual(piece)
  })
})
