// The child process of the recogniser (recognizer.ts): native code that blocks while it works and may crash, so it runs
// on its own. Arguments: the model's folder, the number of threads. It gets pieces of sound and answers each with its text.
import { writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import type { PieceAnswer } from './types'

/** What is used of sherpa-onnx-node, which has no types of its own. */
interface OfflineRecognizer {
  createStream(): { acceptWaveform(o: { sampleRate: number; samples: Float32Array }): void }
  decode(stream: unknown): void
  getResult(stream: unknown): { text: string }
}
interface Sherpa {
  OfflineRecognizer: new (config: object) => OfflineRecognizer
}

// The biggest process of the brain on a small VPS: when memory runs out, this one goes first, and only a dictation fails.
if (process.platform === 'linux') {
  try {
    writeFileSync('/proc/self/oom_score_adj', '1000')
  } catch {
    // Without /proc the kernel chooses by itself.
  }
}

const RATE = 16_000
const [modelDir, threads] = process.argv.slice(2)

function load(): OfflineRecognizer {
  const req = createRequire(import.meta.url)
  const sherpa = req('sherpa-onnx-node') as Sherpa
  return new sherpa.OfflineRecognizer({
    featConfig: { sampleRate: RATE, featureDim: 80 },
    modelConfig: {
      transducer: { encoder: join(modelDir, 'encoder.int8.onnx'), decoder: join(modelDir, 'decoder.int8.onnx'), joiner: join(modelDir, 'joiner.int8.onnx') },
      tokens: join(modelDir, 'tokens.txt'),
      numThreads: Number(threads),
      provider: 'cpu',
      modelType: 'nemo_transducer'
    }
  })
}

let recognizer: OfflineRecognizer | null = null

function answer(samples: Float32Array): PieceAnswer {
  try {
    recognizer ??= load()
  } catch (e) {
    return { error: `the speech model could not be loaded: ${e instanceof Error ? e.message : String(e)}` }
  }
  try {
    const stream = recognizer.createStream()
    stream.acceptWaveform({ sampleRate: RATE, samples })
    recognizer.decode(stream)
    return { text: recognizer.getResult(stream).text }
  } catch {
    // The engine's own message is left out: it may quote what it was working on.
    return { error: 'the sound could not be recognised' }
  }
}

process.on('message', (m) => process.send!(answer(m as Float32Array)))
