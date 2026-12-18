/** The memory the model needs grows with the length of what it gets at once: 5 minutes whole take 6.5 GB. */
export const PIECE_SECONDS = 15

const RATE = 16_000
const MAX = PIECE_SECONDS * RATE
const QUIET = 0.3 * RATE
const STEP = 0.05 * RATE

/** Cuts 16 kHz sound at the quietest 0.3 s between 60 % and 100 % of each piece, so that a word is seldom cut in two. */
export function pieces(samples: Float32Array): Float32Array[] {
  const out: Float32Array[] = []
  let from = 0
  while (samples.length - from > MAX) {
    let cut = from + MAX
    let least = Infinity
    for (let at = from + 0.6 * MAX; at + QUIET <= from + MAX; at += STEP) {
      let loudness = 0
      for (let i = at; i < at + QUIET; i++) loudness += samples[i] ** 2
      if (loudness < least) {
        least = loudness
        cut = at + QUIET / 2
      }
    }
    out.push(samples.subarray(from, cut))
    from = cut
  }
  if (from < samples.length) out.push(samples.subarray(from))
  return out
}
