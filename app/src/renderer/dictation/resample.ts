import { SAMPLE_RATE } from '../../shared/dictation'

/** How many waves of the cutoff the filter reaches to each side. More: sharper, and more work. */
const REACH = 16

const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a)

/** The weights of the input samples around one output sample that lies `offset` (0 to 1) after the middle one. */
function weights(half: number, offset: number, cutoff: number): Float64Array {
  const w = new Float64Array(2 * half + 1)
  let sum = 0
  for (let i = 0; i < w.length; i++) {
    const x = i - half - offset
    const phase = Math.PI * 2 * cutoff * x
    const sinc = x === 0 ? 1 : Math.sin(phase) / phase
    const at = x / (half + 1)
    const blackman = 0.42 + 0.5 * Math.cos(Math.PI * at) + 0.08 * Math.cos(2 * Math.PI * at)
    sum += w[i] = sinc * blackman
  }
  return w.map((v) => v / sum)
}

/**
 * Sound of any rate to 16 kHz, block by block. What 16 kHz cannot hold (above 8 kHz) is filtered out first, else it
 * would come back as noise within the speech. Our own, since not every browser takes the sound of a microphone into an
 * AudioContext of another rate.
 */
export function resampler(from: number): { push(block: Float32Array): Float32Array; end(): Float32Array } {
  const g = gcd(from, SAMPLE_RATE)
  /** `step` input samples give `per` output samples. */
  const step = from / g
  const per = SAMPLE_RATE / g
  const cutoff = (0.45 * Math.min(from, SAMPLE_RATE)) / from
  const half = from === SAMPLE_RATE ? 0 : Math.ceil(REACH / (2 * cutoff))
  const filters = Array.from({ length: per }, (_, i) => weights(half, ((i * step) % per) / per, cutoff))

  /** Input that is still needed; `first` is the number of its first sample. Silence before the beginning. */
  let kept = new Float32Array(half)
  let first = -half
  let given = 0
  let made = 0

  const run = (block: Float32Array, upTo: () => number): Float32Array => {
    const input = new Float32Array(kept.length + block.length)
    input.set(kept)
    input.set(block, kept.length)
    const last = upTo()
    const out = new Float32Array(Math.max(0, Math.ceil((last * per) / step) - made))
    for (let n = 0; n < out.length; n++, made++) {
      const middle = Math.floor((made * step) / per)
      const w = filters[made % per]
      const start = middle - half - first
      let v = 0
      for (let i = 0; i < w.length; i++) v += w[i] * input[start + i]
      out[n] = v
    }
    const next = Math.floor((made * step) / per) - half
    const drop = Math.min(Math.max(0, next - first), input.length)
    kept = input.slice(drop)
    first += drop
    return out
  }
  return {
    push: (block) => run(block, () => (given += block.length) - half),
    end: () => run(new Float32Array(half), () => given)
  }
}

/** 16-bit little-endian. */
export function toPcm(samples: Float32Array): Uint8Array {
  const out = new DataView(new ArrayBuffer(samples.length * 2))
  samples.forEach((s, i) => out.setInt16(i * 2, Math.max(-32_768, Math.min(32_767, Math.round(s * 32_768))), true))
  return new Uint8Array(out.buffer)
}
