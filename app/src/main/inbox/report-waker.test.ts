// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EngineHttpError } from '../engine-api/http'
import { ReportWaker, type WakeResult } from './report-waker'

const MIN = 60_000

function setup(wake: (id: string, profile: string) => Promise<WakeResult> = async () => 'woken') {
  let now = 0
  const get = vi.fn(async (): Promise<any> => ({ reports: [] }))
  const woke = vi.fn(wake)
  const w = new ReportWaker({ get } as any, woke, () => now)
  const waiting = (...r: [string, number][]) => get.mockResolvedValue({ reports: r.map(([session_id, event_id]) => ({ session_id, event_id, profile: 'neo' })) })
  return { w, get, woke, waiting, pass: (ms: number) => void (now += ms) }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('ReportWaker', () => {
  it('opens each conversation with a waiting report once, also with reports on several boards', async () => {
    const { w, woke, waiting } = setup()
    waiting(['a', 3], ['a', 7], ['b', 1])
    await w.pollOnce()
    expect(woke.mock.calls).toEqual([['a', 'neo'], ['b', 'neo']])
    await w.pollOnce()
    expect(woke).toHaveBeenCalledTimes(2)
  })

  it('tries again with longer waits, then only for a newer report', async () => {
    const { w, woke, waiting, pass } = setup()
    waiting(['a', 3])
    for (const wait of [0, MIN, 5 * MIN, 30 * MIN, 60 * MIN]) {
      pass(wait)
      await w.pollOnce()
    }
    expect(woke).toHaveBeenCalledTimes(5)
    pass(10 * 60 * MIN)
    await w.pollOnce()
    expect(woke).toHaveBeenCalledTimes(5)
    waiting(['a', 4])
    await w.pollOnce()
    expect(woke).toHaveBeenCalledTimes(6)
  })

  it('a busy conversation costs no try; a failing one does not stop the others', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { w, woke, waiting } = setup(async (id) => {
      if (id === 'bad') throw new Error('gone')
      return 'busy'
    })
    waiting(['bad', 1], ['a', 1])
    await w.pollOnce()
    await w.pollOnce()
    expect(woke.mock.calls.map((c) => c[0])).toEqual(['bad', 'a', 'a'])
  })

  it('opens three in a poll and the rest in the next ones', async () => {
    const { w, woke, waiting } = setup()
    waiting(['a', 1], ['b', 1], ['c', 1], ['d', 1])
    await w.pollOnce()
    expect(woke).toHaveBeenCalledTimes(3)
    await w.pollOnce()
    expect(woke).toHaveBeenCalledTimes(4)
  })

  it('an engine without the list is not asked again; any other failure is', async () => {
    vi.useFakeTimers()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { w, get } = setup()
    get.mockRejectedValueOnce(new EngineHttpError(503, 'busy'))
    w.start(1000)
    await vi.advanceTimersByTimeAsync(1000)
    expect(get).toHaveBeenCalledTimes(2)
    get.mockRejectedValueOnce(new EngineHttpError(404, 'not found'))
    await vi.advanceTimersByTimeAsync(10_000)
    expect(get).toHaveBeenCalledTimes(3)
  })
})
