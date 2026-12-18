import { MAX_PCM, SAMPLE_RATE } from '../../shared/dictation'
import workletUrl from './pcm-worklet.ts?worker&url'
import { resampler, toPcm } from './resample'

/** `refused`: by the owner, the browser or macOS. `missing`: the machine has no microphone. `insecure`: browsers give none to a page without https. */
export type MicProblem = 'refused' | 'missing' | 'insecure' | 'broken'

export interface RecordingEvents {
  /** The first sound is there: what is said before it is lost. */
  started(): void
  /** About ten times a second. `level`: 0 (silence) to 1. */
  progress(seconds: number, level: number): void
  /** It ends, by `stop`, after 5 minutes, or because the microphone went away. `done` follows at once. */
  ending(): void
  /** 16-bit little-endian, mono, 16 kHz. Null: stopped before the microphone was open. */
  done(pcm: Uint8Array | null): void
  failed(problem: MicProblem): void
}

export interface Recording {
  stop(): void
  cancel(): void
}

/**
 * Echo cancelling and noise filtering stay off: they are made for calls, cut the beginnings and ends of words, and nothing
 * plays here that could echo. The gain stays on: a quiet or far microphone is then loud enough to be recognised.
 */
const SOUND: MediaTrackConstraints = { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: true }

/** A microphone that is open gives its first sound within this, or it never will. */
const SOUND_WITHIN_MS = 5_000
/** The sound thread gives its last sound at once; one that does not run any more never answers. */
const END_WITHIN_MS = 300

/** Below this a room is silent. */
const FLOOR_DB = -60

function levelOf(block: Float32Array): number {
  let sum = 0
  for (const s of block) sum += s * s
  const db = 10 * Math.log10(sum / block.length)
  return Math.max(0, Math.min(1, 1 - db / FLOOR_DB))
}

const problemOf = (e: unknown): MicProblem => {
  const name = e instanceof DOMException ? e.name : ''
  return name === 'NotAllowedError' ? 'refused' : name === 'NotFoundError' ? 'missing' : 'broken'
}

/** Call it inside a press: Safari turns the sound on only there. After `done`, `failed` or `cancel` nothing more comes. */
export function record(on: RecordingEvents): Recording {
  const pcm = new Uint8Array(MAX_PCM)
  let filled = 0
  let isOpen = false
  let heard = false
  let isEnding = false
  let over = false
  let node: AudioWorkletNode | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  let release = (): void => undefined
  let rest = (): Float32Array => new Float32Array(0)

  const add = (samples: Float32Array): void => {
    const bytes = toPcm(samples).subarray(0, MAX_PCM - filled)
    pcm.set(bytes, filled)
    filled += bytes.length
  }
  const end = (): void => {
    over = true
    clearTimeout(timer)
    release()
  }
  const fail = (problem: MicProblem): void => {
    if (over) return
    end()
    on.failed(problem)
  }
  const finish = (): void => {
    if (over) return
    end()
    add(rest())
    on.done(pcm.slice(0, filled))
  }
  const stop = (): void => {
    if (over || isEnding) return
    if (!isOpen) {
      end()
      return on.done(null)
    }
    isEnding = true
    on.ending()
    if (!node || filled === MAX_PCM) return finish()
    // The last words are still on their way.
    clearTimeout(timer)
    timer = setTimeout(finish, END_WITHIN_MS)
    node.port.postMessage('end')
  }

  const open = async (): Promise<void> => {
    if (!navigator.mediaDevices) {
      // Nothing is reported before `record` has returned.
      await Promise.resolve()
      return fail('insecure')
    }
    const ctx = new AudioContext()
    let stream: MediaStream | null = null
    release = () => {
      if (node) {
        node.port.onmessage = null
        node.disconnect()
      }
      for (const t of stream?.getTracks() ?? []) t.stop()
      ctx.onstatechange = null
      void ctx.close().catch(() => undefined)
    }
    void ctx.resume().catch(() => undefined)
    const worklet = ctx.audioWorklet.addModule(workletUrl)
    worklet.catch(() => undefined)
    stream = await navigator.mediaDevices.getUserMedia({ audio: SOUND, video: false })
    if (over) return release()
    isOpen = true
    timer = setTimeout(() => fail('broken'), SOUND_WITHIN_MS)
    await worklet
    if (over) return
    // Safari may have stopped it while the permission was asked for.
    void ctx.resume().catch(() => undefined)

    const { push, end: last } = resampler(ctx.sampleRate)
    rest = last
    let unsaid = 0
    node = new AudioWorkletNode(ctx, 'pcm', { channelCount: 1, channelCountMode: 'explicit' })
    node.port.onmessage = ({ data }: MessageEvent<Float32Array | null>) => {
      if (!data) return finish()
      if (!heard) {
        heard = true
        clearTimeout(timer)
        on.started()
      }
      add(push(data))
      if (isEnding) return
      unsaid += data.length
      if (unsaid >= ctx.sampleRate / 10) {
        unsaid = 0
        on.progress(filled / 2 / SAMPLE_RATE, levelOf(data))
      }
      if (filled === MAX_PCM) stop()
    }
    ctx.createMediaStreamSource(stream).connect(node)
    // It gives no sound out, but a node that leads nowhere is not run everywhere.
    node.connect(ctx.destination)
    for (const t of stream.getAudioTracks()) t.addEventListener('ended', () => (heard ? stop() : fail('broken')))
    // A phone call, for example.
    ctx.onstatechange = () => {
      if (ctx.state !== 'running' && heard) stop()
    }
  }
  open().catch((e) => fail(problemOf(e)))

  return { stop, cancel: () => void (over || end()) }
}
