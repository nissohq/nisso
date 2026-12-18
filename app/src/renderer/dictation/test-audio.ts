import { vi } from 'vitest'

/** A microphone for jsdom. `speak` sends sound the way the worklet does. */
export function fakeAudio(rate = 48_000) {
  const tracks: (EventTarget & { stop: ReturnType<typeof vi.fn> })[] = []
  const contexts: FakeContext[] = []
  interface Port {
    onmessage: ((e: { data: Float32Array | null }) => void) | null
    postMessage(): void
  }
  /** `never`: the context does not run. `noWorklet`: its file cannot be loaded. `holdsEnd`: the worklet does not answer the end by itself. */
  const how = { never: false, noWorklet: false, holdsEnd: false }
  const ports: Port[] = []

  class FakeContext {
    state = 'suspended'
    sampleRate = rate
    destination = {}
    onstatechange: (() => void) | null = null
    audioWorklet = { addModule: vi.fn(async () => { if (how.noWorklet) throw new DOMException('x', 'AbortError') }) }
    constructor() {
      contexts.push(this)
    }
    resume = vi.fn(() => (how.never ? new Promise<void>(() => undefined) : Promise.resolve(void (this.state = 'running'))))
    close = vi.fn(async () => void (this.state = 'closed'))
    createMediaStreamSource = () => ({ connect: (n: unknown) => n, disconnect: vi.fn() })
  }
  class FakeNode {
    port: Port = { onmessage: null, postMessage: () => void (how.holdsEnd || this.port.onmessage?.({ data: null })) }
    constructor() {
      ports.push(this.port)
    }
    connect = vi.fn()
    disconnect = vi.fn()
  }
  const getUserMedia = vi.fn(async (_c?: MediaStreamConstraints) => {
    const track = Object.assign(new EventTarget(), { stop: vi.fn() })
    tracks.push(track)
    return { getTracks: () => [track], getAudioTracks: () => [track] }
  })
  vi.stubGlobal('AudioContext', FakeContext)
  vi.stubGlobal('AudioWorkletNode', FakeNode)
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } })

  return {
    getUserMedia,
    tracks,
    contexts,
    how,
    /** What the worklet still has at the end; it says so with null. */
    sayEnd: (last: Float32Array) => [last, null].forEach((data) => ports.at(-1)?.onmessage?.({ data })),
    /** Resolves when the microphone is open. */
    open: () => vi.waitFor(() => { if (!ports.at(-1)?.onmessage) throw new Error('not open yet') }),
    speak(seconds: number, loud = 0.2) {
      const all = Math.round(seconds * rate)
      for (let i = 0; i < all; i += rate) ports.at(-1)?.onmessage?.({ data: new Float32Array(Math.min(rate, all - i)).fill(loud) })
    },
    /** Every microphone that was opened is let go. */
    isReleased: () => tracks.every((t) => t.stop.mock.calls.length > 0) && contexts.every((c) => c.state === 'closed')
  }
}
export type FakeAudio = ReturnType<typeof fakeAudio>
