import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MAX_PCM } from '../../shared/dictation'
import { record } from './recorder'
import { fakeAudio, type FakeAudio } from './test-audio'

let mic: FakeAudio
beforeEach(() => void (mic = fakeAudio()))
afterEach(() => vi.unstubAllGlobals())

const start = () => {
  const on = { started: vi.fn(), progress: vi.fn(), ending: vi.fn(), done: vi.fn(), failed: vi.fn() }
  return { on, recording: record(on) }
}
const tick = () => new Promise((r) => setTimeout(r))

describe('record', () => {
  it('asks for one channel of sound and no picture, and gives 16 kHz 16-bit sound', async () => {
    const { on, recording } = start()
    await mic.open()
    expect(mic.getUserMedia).toHaveBeenCalledWith({ audio: expect.objectContaining({ channelCount: 1 }), video: false })
    mic.speak(2)
    recording.stop()
    expect(on.done).toHaveBeenCalledOnce()
    expect(on.done.mock.calls[0][0]).toBeInstanceOf(Uint8Array)
    expect(on.done.mock.calls[0][0].byteLength).toBe(2 * 32_000)
  })

  it('the sound is turned on inside the press (Safari), before the microphone is asked for', () => {
    start()
    expect(mic.contexts[0].resume).toHaveBeenCalled()
  })

  it('tells the time and the level', async () => {
    const { on } = start()
    await mic.open()
    mic.speak(3)
    const [seconds, level] = on.progress.mock.lastCall!
    expect(seconds).toBeGreaterThan(2.9)
    expect(level).toBeGreaterThan(0.5)
    expect(level).toBeLessThanOrEqual(1)
    mic.speak(1, 0)
    expect(on.progress.mock.lastCall![1]).toBe(0)
  })

  it('5 minutes stop it', async () => {
    mic = fakeAudio(16_000)
    const { on } = start()
    await mic.open()
    mic.speak(299)
    expect(on.done).not.toHaveBeenCalled()
    mic.speak(10)
    expect(on.done).toHaveBeenCalledOnce()
    expect(on.done.mock.calls[0][0].byteLength).toBe(MAX_PCM)
    expect(mic.isReleased()).toBe(true)
  })

  it('the microphone is released after stop and cancel, and cancel gives nothing', async () => {
    const a = start()
    await mic.open()
    a.recording.stop()
    expect(mic.isReleased()).toBe(true)
    const b = start()
    await vi.waitFor(() => expect(mic.tracks).toHaveLength(2))
    await tick()
    mic.speak(1)
    b.recording.cancel()
    expect(mic.isReleased()).toBe(true)
    expect(b.on.done).not.toHaveBeenCalled()
  })

  it('a microphone that is given only after the cancel is let go at once', async () => {
    const { on, recording } = start()
    recording.cancel()
    await vi.waitFor(() => expect(mic.tracks).toHaveLength(1))
    await tick()
    expect(mic.isReleased()).toBe(true)
    expect(on.done).not.toHaveBeenCalled()
    expect(on.failed).not.toHaveBeenCalled()
  })

  it.each([
    ['NotAllowedError', 'refused'],
    ['NotFoundError', 'missing'],
    ['NotReadableError', 'broken']
  ])('%s: %s', async (name, problem) => {
    mic.getUserMedia.mockRejectedValue(new DOMException('x', name))
    const { on } = start()
    await vi.waitFor(() => expect(on.failed).toHaveBeenCalledExactlyOnceWith(problem))
    expect(mic.isReleased()).toBe(true)
  })

  it('a page without microphones (no https) is told so', async () => {
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: undefined })
    const { on } = start()
    // Never before the caller has the recording in its hands.
    expect(on.failed).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(on.failed).toHaveBeenCalledExactlyOnceWith('insecure'))
    expect(mic.contexts).toHaveLength(0)
  })

  it('says when the first sound is there: only from then on it records', async () => {
    const { on } = start()
    await mic.open()
    expect(on.started).not.toHaveBeenCalled()
    mic.speak(2)
    expect(on.started).toHaveBeenCalledOnce()
  })

  it('stopped before the microphone was open: nothing; open but without sound: empty', async () => {
    const a = start()
    a.recording.stop()
    expect(a.on.done).toHaveBeenCalledExactlyOnceWith(null)
    const b = start()
    await mic.open()
    b.recording.stop()
    expect(b.on.done.mock.calls[0][0]).toHaveLength(0)
  })

  it('a context that never runs is told, and the microphone is released', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      mic.how.never = true
      const { on } = start()
      for (let i = 0; i < 20; i++) await Promise.resolve()
      vi.advanceTimersByTime(4_900)
      expect(on.failed).not.toHaveBeenCalled()
      vi.advanceTimersByTime(200)
      expect(on.failed).toHaveBeenCalledExactlyOnceWith('broken')
      expect(mic.isReleased()).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a worklet that cannot be loaded is told, and the microphone is released', async () => {
    mic.how.noWorklet = true
    const { on } = start()
    await vi.waitFor(() => expect(on.failed).toHaveBeenCalledExactlyOnceWith('broken'))
    expect(mic.tracks).toHaveLength(1)
    expect(mic.isReleased()).toBe(true)
  })

  describe('the end of what was said', () => {
    it('is waited for before the microphone is released', async () => {
      mic.how.holdsEnd = true
      const { on, recording } = start()
      await mic.open()
      mic.speak(1)
      recording.stop()
      expect(on.ending).toHaveBeenCalledOnce()
      expect(on.done).not.toHaveBeenCalled()
      expect(mic.isReleased()).toBe(false)
      mic.sayEnd(new Float32Array(24_000).fill(0.2))
      expect(on.done).toHaveBeenCalledOnce()
      expect(on.done.mock.calls[0][0].byteLength).toBe(1.5 * 32_000)
      expect(mic.isReleased()).toBe(true)
    })
    it('is not waited for for ever', async () => {
      mic.how.holdsEnd = true
      const { on, recording } = start()
      await mic.open()
      mic.speak(1)
      recording.stop()
      await vi.waitFor(() => expect(on.done).toHaveBeenCalledOnce())
      expect(on.done.mock.calls[0][0].byteLength).toBe(32_000)
      expect(mic.isReleased()).toBe(true)
    })
  })

  it('a microphone that is pulled out before the first sound is told', async () => {
    const { on } = start()
    await mic.open()
    mic.tracks[0].dispatchEvent(new Event('ended'))
    expect(on.failed).toHaveBeenCalledExactlyOnceWith('broken')
    expect(mic.isReleased()).toBe(true)
  })

  it('a microphone that is pulled out, or a phone call, ends it and keeps what was said', async () => {
    const a = start()
    await mic.open()
    mic.speak(1)
    mic.tracks[0].dispatchEvent(new Event('ended'))
    expect(a.on.done).toHaveBeenCalledOnce()
    const b = start()
    await vi.waitFor(() => expect(mic.tracks).toHaveLength(2))
    await tick()
    mic.speak(1)
    mic.contexts[1].state = 'interrupted'
    mic.contexts[1].onstatechange!()
    expect(b.on.done).toHaveBeenCalledOnce()
    expect(mic.isReleased()).toBe(true)
  })
})
