/** The time, replaceable in tests. */
export interface Clock {
  now(): number
  /** Calls `cb` once after `ms`; what it returns takes that back. */
  after(ms: number, cb: () => void): () => void
}

export const realClock: Clock = {
  now: () => Date.now(),
  after(ms, cb) {
    const t = setTimeout(cb, ms)
    return () => clearTimeout(t)
  }
}
