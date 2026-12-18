const RATE = 16_000
const WINDOW = 0.05 * RATE
/** -60 dB, over 0.05 s: the faintest speech into a laptop is well above it. */
const FAINT = 0.001
const SHORTEST = 3 * RATE
const LEAD = 0.5 * RATE

/**
 * What the model gets for a piece of sound: null when it is too faint for speech, and at least 3 s, with silence added.
 * Without this the model makes words up: in short sound without speech it hears "Yeah." or "Thank you." (29 of
 * 152 made noises on 2026-12-17; with it, 1 of 191), and a few samples alone abort its process.
 */
export function audible(piece: Float32Array): Float32Array | null {
  let loudest = 0
  for (let at = 0; at < piece.length; at += WINDOW) {
    let sum = 0
    for (const v of piece.subarray(at, at + WINDOW)) sum += v * v
    loudest = Math.max(loudest, sum / WINDOW)
  }
  if (loudest < FAINT ** 2) return null
  if (piece.length >= SHORTEST) return piece
  const out = new Float32Array(SHORTEST)
  out.set(piece, Math.min(LEAD, SHORTEST - piece.length))
  return out
}
