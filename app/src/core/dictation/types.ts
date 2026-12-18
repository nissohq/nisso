/** Speech to text on this machine. The engine behind it may change, its callers do not. */
export interface Recognizer {
  /** `pcm`: 16-bit little-endian, mono, 16 kHz. `ms` is the work itself, without the wait for an earlier call. */
  transcribe(pcm: Uint8Array, signal?: AbortSignal): Promise<{ text: string; ms: number }>
  /** Ends the child and every call that waits for it. */
  stop(): Promise<void>
}

/** The worker's answer to one piece of sound. An error never holds text or sound. */
export type PieceAnswer = { text: string } | { error: string }

/** The worker process. It gets one piece at a time and answers each once. */
export interface WorkerChild {
  post(piece: Float32Array): void
  onMessage(cb: (m: PieceAnswer) => void): void
  /** However it ended, also when it could not be started. It may be called twice. */
  onExit(cb: () => void): void
  /** At once: a piece in the works does not delay it. */
  kill(): void
}

/** Starts the worker with these arguments: `nodeFork` (node-fork.ts), or a fake in the tests. */
export type Fork = (args: string[]) => WorkerChild
