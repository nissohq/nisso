/** Samples a second, mono, of the sound that the recogniser gets; each is 16-bit little-endian. */
export const SAMPLE_RATE = 16_000
/** Bytes of 5 minutes: the most that is taken at once. */
export const MAX_PCM = 5 * 60 * SAMPLE_RATE * 2

/** How long a machine that asks another one waits for the text of so many bytes of sound: 2 minutes, and twice the sound's length. */
export const transcribeLimitMs = (bytes: number): number => 120_000 + 2_000 * Math.round(Math.min(bytes, MAX_PCM) / (SAMPLE_RATE * 2))

/**
 * Dictation on the machine that answers. `bytes`: the whole model, `done`: how much of it is there.
 * `cannot`: 'memory' and 'disk' are judged when it is turned on, and another press judges again; 'system' stays.
 * 'disk' also comes at a start or during the download, with dictation still on: turning it off works in `cannot` too.
 * `failed`: `error` is for `errorMessage`; turning it on again goes on with the download.
 */
export type DictationState =
  | { state: 'off'; bytes: number }
  | { state: 'downloading'; done: number; bytes: number }
  | { state: 'ready' }
  | { state: 'cannot'; why: 'memory' | 'disk' | 'system' }
  | { state: 'failed'; error: string }
