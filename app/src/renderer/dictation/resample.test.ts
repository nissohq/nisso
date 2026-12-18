import { describe, expect, it } from 'vitest'
import { SAMPLE_RATE } from '../../shared/dictation'
import { resampler, toPcm } from './resample'

const tone = (hz: number, rate: number, seconds = 1): Float32Array => Float32Array.from({ length: rate * seconds }, (_, i) => 0.5 * Math.sin((2 * Math.PI * hz * i) / rate))

/** As it comes from the microphone: in blocks that fit neither rate. */
function run(input: Float32Array, rate: number, block = 1024): Float32Array {
  const r = resampler(rate)
  const out: number[] = []
  for (let i = 0; i < input.length; i += block) out.push(...r.push(input.subarray(i, i + block)))
  out.push(...r.end())
  return Float32Array.from(out)
}

/** Without the ends, where the filter reaches beyond the sound. */
const loudness = (s: Float32Array): number => Math.sqrt(s.subarray(500, -500).reduce((n, v) => n + v * v, 0) / (s.length - 1000))

describe('resampler', () => {
  it('48 kHz is turned into 16 kHz', () => {
    const out = run(tone(440, 48_000), 48_000)
    expect(out.length).toBe(SAMPLE_RATE)
    const same = tone(440, SAMPLE_RATE)
    for (let i = 500; i < out.length - 500; i++) expect(Math.abs(out[i] - same[i])).toBeLessThan(0.005)
  })

  it.each([44_100, 24_000, 16_000, 8_000])('%i Hz too', (rate) => {
    const out = run(tone(440, rate), rate)
    expect(out.length).toBe(SAMPLE_RATE)
    const same = tone(440, SAMPLE_RATE)
    for (let i = 500; i < out.length - 500; i++) expect(Math.abs(out[i] - same[i])).toBeLessThan(0.005)
  })

  it('what 16 kHz cannot hold is filtered out first: it would come back as another tone', () => {
    const speech = loudness(run(tone(6_000, 48_000), 48_000))
    const above = loudness(run(tone(10_000, 48_000), 48_000))
    expect(speech).toBeGreaterThan(0.34)
    expect(20 * Math.log10(above / speech)).toBeLessThan(-60)
  })

  it('the size of the blocks makes no difference', () => {
    const input = tone(300, 44_100)
    expect(run(input, 44_100, 128)).toEqual(run(input, 44_100, 4096))
  })
})

describe('toPcm', () => {
  it('is 16-bit little-endian, and a sample that is too loud is cut, not wrapped', () => {
    expect([...toPcm(Float32Array.from([0, 0.5, -0.5, 1.5, -1.5]))]).toEqual([0, 0, 0, 0x40, 0, 0xc0, 0xff, 0x7f, 0, 0x80])
  })
})
