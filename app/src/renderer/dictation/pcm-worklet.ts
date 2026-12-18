/** Runs on the browser's sound thread (recorder.ts loads it) and passes the microphone's samples on to the page. */
declare class AudioWorkletProcessor {
  readonly port: MessagePort
}
declare function registerProcessor(name: string, processor: unknown): void

/** The browser gives 128 samples at a time; a message for each would be 375 a second. */
const BLOCK = 1024

class Pcm extends AudioWorkletProcessor {
  private block = new Float32Array(BLOCK)
  private filled = 0

  constructor() {
    super()
    // Any message asks for the end: what is left, then null.
    this.port.onmessage = () => {
      if (this.filled) this.port.postMessage(this.block.slice(0, this.filled))
      this.filled = 0
      this.port.postMessage(null)
    }
  }

  process(inputs: Float32Array[][]): boolean {
    // No channel while the microphone is not connected.
    const sound = inputs[0]?.[0]
    if (sound) {
      this.block.set(sound, this.filled)
      this.filled += sound.length
      if (this.filled >= BLOCK) {
        this.port.postMessage(this.block, [this.block.buffer])
        this.block = new Float32Array(BLOCK)
        this.filled = 0
      }
    }
    return true
  }
}
registerProcessor('pcm', Pcm)

export {}
