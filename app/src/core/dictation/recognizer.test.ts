// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MAX_PCM } from '../../shared/dictation'
import { createRecognizer } from './recognizer'
import type { Fork, PieceAnswer, WorkerChild } from './types'

const SECOND = 16_000 * 2
/** As many bytes of a tone. */
const tone = (bytes: number): Uint8Array => new Uint8Array(Int16Array.from({ length: bytes / 2 }, (_, i) => 8000 * Math.sin(i / 5)).buffer)

/** A child that answers when the test says so. */
class FakeChild implements WorkerChild {
  got: Float32Array[] = []
  killed = false
  private message: (m: PieceAnswer) => void = () => undefined
  private exit: () => void = () => undefined
  constructor(readonly args: string[]) {}
  post(piece: Float32Array) {
    this.got.push(piece)
  }
  onMessage(cb: (m: PieceAnswer) => void) {
    this.message = cb
  }
  onExit(cb: () => void) {
    this.exit = cb
  }
  kill() {
    this.killed = true
    this.exit()
  }
  async answer(m: PieceAnswer) {
    const n = this.got.length
    this.message(m)
    // The next piece, if there is one, is on its way after this.
    await new Promise((r) => setImmediate(r))
    return this.got.length > n
  }
  crash() {
    this.exit()
  }
}

function setup(o: { idleMs?: number } = {}) {
  const children: FakeChild[] = []
  const fork: Fork = (args) => {
    const c = new FakeChild(args)
    children.push(c)
    return c
  }
  const rec = createRecognizer({ modelDir: '/model', fork, ...o })
  /** Waits until child `i` has `n` pieces. */
  const sent = async (i: number, n: number) => {
    await vi.waitFor(() => expect(children[i]?.got.length).toBe(n))
    return children[i]
  }
  return { rec, children, sent }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('createRecognizer', () => {
  it('the child starts at the first call and the second call uses the same child', async () => {
    const { rec, children, sent } = setup()
    expect(children).toHaveLength(0)
    const a = rec.transcribe(tone(SECOND))
    void (await sent(0, 1)).answer({ text: ' one ' })
    expect((await a).text).toBe('one')
    const b = rec.transcribe(tone(SECOND))
    void (await sent(0, 2)).answer({ text: 'two' })
    expect(await b).toEqual({ text: 'two', ms: expect.any(Number) })
    expect(children).toHaveLength(1)
    expect(children[0].args[0]).toBe('/model')
  })

  it('the threads: at most 4 and at least 1', async () => {
    const { rec, sent } = setup()
    const a = rec.transcribe(tone(SECOND))
    const c = await sent(0, 1)
    expect(Number(c.args[1])).toBeGreaterThanOrEqual(1)
    expect(Number(c.args[1])).toBeLessThanOrEqual(4)
    void c.answer({ text: '' })
    expect((await a).text).toBe('')
  })

  it('reads 16-bit little-endian samples, wherever they start in their buffer', async () => {
    const { rec, sent } = setup()
    const bytes = new Uint8Array(1 + 4 * SECOND)
    new DataView(bytes.buffer).setInt16(1, -32_768, true)
    new DataView(bytes.buffer).setInt16(3, 16_384, true)
    const a = rec.transcribe(bytes.subarray(1))
    const c = await sent(0, 1)
    expect([...c.got[0].subarray(0, 3)]).toEqual([-1, 0.5, 0])
    expect(c.got[0]).toHaveLength(64_000)
    void c.answer({ text: 'x' })
    await a
  })

  it('long sound goes in pieces, and their texts are joined with one space', async () => {
    const { rec, sent } = setup()
    const a = rec.transcribe(tone(40 * SECOND))
    const c = await sent(0, 1)
    const texts = ['First.', ' ', ' Third. ', 'Fourth.', 'Fifth.', 'Sixth.']
    let n = 0
    while (await c.answer({ text: texts[n++] }));
    expect(c.got.reduce((s, p) => s + p.length, 0)).toBe(40 * 16_000)
    expect((await a).text).toBe(['First.', ...texts.slice(2, n).map((t) => t.trim())].join(' '))
  })

  it('calls are done one after another', async () => {
    const { rec, children, sent } = setup()
    const a = rec.transcribe(tone(SECOND))
    const b = rec.transcribe(tone(SECOND))
    const c = await sent(0, 1)
    expect(await c.answer({ text: 'a' })).toBe(true)
    void c.answer({ text: 'b' })
    expect([(await a).text, (await b).text]).toEqual(['a', 'b'])
    expect(children).toHaveLength(1)
  })

  it('it ends when idle and starts again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { rec, children } = setup({ idleMs: 1000 })
    const call = async (i: number, text: string) => {
      const r = rec.transcribe(tone(SECOND))
      await new Promise((done) => setImmediate(done))
      await children[i].answer({ text })
      return (await r).text
    }
    expect(await call(0, 'a')).toBe('a')
    vi.advanceTimersByTime(900)
    expect(await call(0, 'b')).toBe('b')
    vi.advanceTimersByTime(900)
    expect(children[0].killed).toBe(false)
    vi.advanceTimersByTime(200)
    expect(children[0].killed).toBe(true)
    expect(await call(1, 'c')).toBe('c')
  })

  it('it is not idle while it works, however long that takes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { rec, children } = setup({ idleMs: 1000 })
    for (const text of ['a', 'b']) {
      const r = rec.transcribe(tone(SECOND))
      await new Promise((done) => setImmediate(done))
      vi.advanceTimersByTime(5000)
      expect(children[0].killed).toBe(false)
      await children[0].answer({ text })
      expect((await r).text).toBe(text)
    }
  })

  it('a crash fails that call and the next one works', async () => {
    const { rec, children, sent } = setup()
    const a = rec.transcribe(tone(SECOND))
    const b = rec.transcribe(tone(SECOND))
    ;(await sent(0, 1)).crash()
    await expect(a).rejects.toThrow(/ended/)
    void (await sent(1, 1)).answer({ text: 'b' })
    expect((await b).text).toBe('b')
    expect(children).toHaveLength(2)
  })

  it('a crash between two calls is not noticed by the next one', async () => {
    const { rec, sent } = setup()
    const a = rec.transcribe(tone(SECOND))
    void (await sent(0, 1)).answer({ text: 'a' })
    await a
    ;(await sent(0, 1)).crash()
    const b = rec.transcribe(tone(SECOND))
    void (await sent(1, 1)).answer({ text: 'b' })
    expect((await b).text).toBe('b')
  })

  it('an error of the worker fails the call, and the next one gets a new child', async () => {
    const { rec, children, sent } = setup()
    const a = rec.transcribe(tone(SECOND))
    void (await sent(0, 1)).answer({ error: 'no model' })
    await expect(a).rejects.toThrow('no model')
    expect(children[0].killed).toBe(true)
    const b = rec.transcribe(tone(SECOND))
    void (await sent(1, 1)).answer({ text: 'b' })
    expect((await b).text).toBe('b')
  })

  describe('a child that gives no answer', () => {
    const tick = () => new Promise((done) => setImmediate(done))
    const hung = async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const s = setup()
      const a = s.rec.transcribe(tone(SECOND))
      await tick()
      return { ...s, a }
    }

    it('is ended after 3 minutes when it still has to load the model; the call fails and the next one works', async () => {
      const { rec, children, a } = await hung()
      const failed = expect(a).rejects.toThrow('the speech recogniser did not answer in time')
      vi.advanceTimersByTime(179_000)
      expect(children[0].killed).toBe(false)
      vi.advanceTimersByTime(1000)
      await failed
      expect(children[0].killed).toBe(true)
      const b = rec.transcribe(tone(SECOND))
      await tick()
      await children[1].answer({ text: 'b' })
      expect((await b).text).toBe('b')
    })

    it('is ended after 1 minute at any later piece', async () => {
      const { rec, children, a } = await hung()
      vi.advanceTimersByTime(100_000)
      await children[0].answer({ text: 'a' })
      expect((await a).text).toBe('a')
      const b = rec.transcribe(tone(SECOND))
      const failed = expect(b).rejects.toThrow('the speech recogniser did not answer in time')
      await tick()
      vi.advanceTimersByTime(59_000)
      expect(children[0].killed).toBe(false)
      vi.advanceTimersByTime(1000)
      await failed
      expect(children[0].killed).toBe(true)
    })

    it('does not hold up the next call when its own caller has gone', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const { rec, children } = setup()
      const gone = new AbortController()
      const a = rec.transcribe(tone(SECOND), gone.signal)
      await tick()
      gone.abort()
      await expect(a).rejects.toThrow(/abort/i)
      const b = rec.transcribe(tone(SECOND))
      await tick()
      expect(children).toHaveLength(1)
      vi.advanceTimersByTime(180_000)
      await tick()
      expect(children[0].killed).toBe(true)
      await children[1].answer({ text: 'b' })
      expect((await b).text).toBe('b')
    })
  })

  it('more than MAX_PCM is refused', async () => {
    const { rec, children } = setup()
    expect(MAX_PCM).toBe(9_600_000)
    await expect(rec.transcribe(new Uint8Array(MAX_PCM + 2))).rejects.toThrow(/long/)
    expect(children).toHaveLength(0)
  })

  it('an odd number of bytes is refused', async () => {
    const { rec, children } = setup()
    await expect(rec.transcribe(new Uint8Array(3))).rejects.toThrow(/16-bit/)
    expect(children).toHaveLength(0)
  })

  it('silence gives no text and starts nothing', async () => {
    const { rec, children } = setup()
    for (const bytes of [0, 2, 40 * SECOND]) expect((await rec.transcribe(new Uint8Array(bytes))).text).toBe('')
    expect(children).toHaveLength(0)
  })

  it('abort ends the call: no more pieces go out, and the child stays for the next call', async () => {
    const { rec, children, sent } = setup()
    const stop = new AbortController()
    const a = rec.transcribe(tone(40 * SECOND), stop.signal)
    const c = await sent(0, 1)
    stop.abort()
    await expect(a).rejects.toThrow(/abort/i)
    const b = rec.transcribe(tone(4 * SECOND))
    // The answer to the aborted piece belongs to nobody; the piece after it is the next call's.
    expect(await c.answer({ text: 'old' })).toBe(true)
    expect(c.got[1].length).toBe(64_000)
    void c.answer({ text: 'b' })
    expect((await b).text).toBe('b')
    expect(children).toHaveLength(1)
  })

  it('a call aborted while it waits, or before it, never reaches the child', async () => {
    const { rec, children, sent } = setup()
    await expect(rec.transcribe(tone(SECOND), AbortSignal.abort())).rejects.toThrow(/abort/i)
    expect(children).toHaveLength(0)
    const a = rec.transcribe(tone(SECOND))
    const stop = new AbortController()
    const b = rec.transcribe(tone(SECOND), stop.signal)
    const c = await sent(0, 1)
    stop.abort()
    await expect(b).rejects.toThrow(/abort/i)
    expect(await c.answer({ text: 'a' })).toBe(false)
    expect((await a).text).toBe('a')
  })

  it('stop ends the child and the calls; a later call starts a new one', async () => {
    const { rec, children, sent } = setup()
    const calls = [rec.transcribe(tone(SECOND)), rec.transcribe(tone(SECOND))]
    const ends = calls.map((p) => expect(p).rejects.toThrow(/stopped/))
    await sent(0, 1)
    await rec.stop()
    await Promise.all(ends)
    expect(children[0].killed).toBe(true)
    expect(children).toHaveLength(1)
    const c = rec.transcribe(tone(SECOND))
    void (await sent(1, 1)).answer({ text: 'c' })
    expect((await c).text).toBe('c')
  })
})
