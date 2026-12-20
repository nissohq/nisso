// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { oneAtATime } from './one-at-a-time'

describe('oneAtATime', () => {
  it('never runs twice at once; calls while one runs make one more run after it, not one each', async () => {
    let running = 0
    let most = 0
    let runs = 0
    const gates: (() => void)[] = []
    const pass = oneAtATime(async () => {
      running++
      most = Math.max(most, running)
      runs++
      await new Promise<void>((ok) => gates.push(ok))
      running--
    })
    const a = pass()
    const b = pass()
    const c = pass()
    expect(b).toBe(c)
    expect(runs).toBe(1)
    gates.shift()!()
    await a
    await new Promise((ok) => setTimeout(ok, 0))
    expect(runs).toBe(2)
    gates.shift()!()
    await Promise.all([b, c])
    expect(most).toBe(1)
    expect(runs).toBe(2)
  })

  it('a failed run does not stop the next one, and its caller hears the failure', async () => {
    let n = 0
    const pass = oneAtATime(async () => {
      if (++n === 1) throw new Error('down')
    })
    const a = pass()
    const b = pass()
    await expect(a).rejects.toThrow('down')
    await expect(b).resolves.toBeUndefined()
    expect(n).toBe(2)
  })
})
