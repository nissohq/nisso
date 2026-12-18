import { availableParallelism } from 'node:os'
import { MAX_PCM } from '../../shared/dictation'
import { audible } from './audible'
import { nodeFork } from './node-fork'
import { pieces } from './pieces'
import type { Fork, PieceAnswer, Recognizer } from './types'

/** No answer for this long means that the child hangs. The slowest measured (emulated x64, 2 cores): 13.7 s of sound in 6.5 s, 8.9 s with the model's load. */
const PIECE_LIMIT_MS = 60_000
const LOAD_LIMIT_MS = 120_000

/** The bots work on the same machine, so at most half of its cores; more than 4 makes it hardly faster. */
const threads = (): number => Math.min(4, Math.max(1, Math.floor(availableParallelism() / 2)))

function samplesOf(pcm: Uint8Array): Float32Array {
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength)
  const out = new Float32Array(pcm.byteLength / 2)
  for (let i = 0; i < out.length; i++) out[i] = view.getInt16(i * 2, true) / 32_768
  return out
}

interface Running {
  /** One at a time: the next only after the answer to the one before. */
  recognise(piece: Float32Array): Promise<string>
  end(): Promise<void>
  exited: Promise<void>
}

function startChild(fork: Fork, modelDir: string): Running {
  const child = fork([modelDir, String(threads())])
  let waiting: ((a: PieceAnswer) => void) | null = null
  let limit = LOAD_LIMIT_MS + PIECE_LIMIT_MS
  let timer: NodeJS.Timeout | undefined
  const settle = (a: PieceAnswer): void => {
    clearTimeout(timer)
    const w = waiting
    waiting = null
    w?.(a)
  }
  child.onMessage(settle)
  const exited = new Promise<void>((done) =>
    child.onExit(() => {
      settle({ error: 'the speech recogniser ended while it worked' })
      done()
    })
  )
  return {
    recognise: (piece) =>
      new Promise((resolve, reject) => {
        waiting = (a) => ('text' in a ? resolve(a.text) : reject(new Error(a.error)))
        timer = setTimeout(() => settle({ error: 'the speech recogniser did not answer in time' }), limit)
        limit = PIECE_LIMIT_MS
        child.post(piece)
      }),
    end: () => {
      child.kill()
      return exited
    },
    exited
  }
}

/**
 * Speech to text in a child process: it starts at the first call, does one call after another, and ends after `idleMs`
 * without work, so that its 1.5-2.5 GB of memory are free again.
 */
export function createRecognizer(o: { modelDir: string; fork?: Fork; idleMs?: number }): Recognizer {
  const { modelDir, fork = nodeFork, idleMs = 300_000 } = o
  let child: Running | null = null
  let idle: NodeJS.Timeout | undefined
  let turn: Promise<void> = Promise.resolve()
  let stopping = new AbortController()

  const start = (): Running => {
    const c = startChild(fork, modelDir)
    void c.exited.then(() => {
      if (child === c) child = null
    })
    return c
  }
  const end = async (): Promise<void> => {
    clearTimeout(idle)
    const c = child
    child = null
    await c?.end()
  }

  const run = async (pcm: Uint8Array, signal: AbortSignal): Promise<{ text: string; ms: number }> => {
    const began = performance.now()
    const texts: string[] = []
    clearTimeout(idle)
    try {
      for (const piece of signal.aborted ? [] : pieces(samplesOf(pcm))) {
        const sound = audible(piece)
        if (!sound) continue
        child ??= start()
        const text = (await child.recognise(sound)).trim()
        // An abort takes effect here, between two pieces: a piece takes less time than loading the model into a new child.
        if (signal.aborted) break
        if (text) texts.push(text)
      }
    } catch (e) {
      void end()
      throw e
    }
    idle = setTimeout(() => void end(), idleMs)
    idle.unref()
    return { text: texts.join(' '), ms: Math.round(performance.now() - began) }
  }

  return {
    async transcribe(pcm, signal) {
      if (pcm.byteLength % 2) throw new Error('the sound is not 16-bit')
      if (pcm.byteLength > MAX_PCM) throw new Error('the sound is too long')
      const ended = signal ? AbortSignal.any([signal, stopping.signal]) : stopping.signal
      ended.throwIfAborted()
      const done = turn.then(() => run(pcm, ended))
      // Only the end is kept, not the text.
      turn = done.then(
        () => undefined,
        () => undefined
      )
      let onAbort = (): void => undefined
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(ended.reason)
        ended.addEventListener('abort', onAbort, { once: true })
      })
      try {
        return await Promise.race([done, aborted])
      } finally {
        ended.removeEventListener('abort', onAbort)
      }
    },
    async stop() {
      stopping.abort(new Error('dictation was stopped'))
      stopping = new AbortController()
      await end()
    }
  }
}
