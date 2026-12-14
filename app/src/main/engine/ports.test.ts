// @vitest-environment node
import { describe, it, expect, beforeEach } from 'vitest'
import net from 'node:net'
import { decodeError } from '../../shared/i18n/errors'
import { pickPort, RESERVED_PORTS } from './ports'
import { isolateHome } from './fixtures'

const occupy = () =>
  new Promise<net.Server>((resolve) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => resolve(s))
  })

describe('pickPort', () => {
  beforeEach(() => {
    isolateHome()
  })

  it('reserves the user engine ports', () => {
    expect([...RESERVED_PORTS]).toEqual([9119, 8888, 9999])
  })

  it('pickPort never returns a reserved port', async () => {
    const answers = [8888, 9119, 51234]
    const tried: number[] = []
    const listen = async (p: number) => {
      tried.push(p)
      return answers.shift() as number
    }
    expect(await pickPort(9999, { listen })).toBe(51234)
    expect(tried).toEqual([0, 0, 0])
  })

  it('gives up after 20 reserved answers', async () => {
    let code: string | null = null
    try {
      await pickPort(null, { listen: async () => 9119 })
    } catch (e) {
      code = decodeError(e)?.code ?? null
    }
    expect(code).toBe('engine.noFreePort')
  })

  it('taken preferred port gives a different free port', async () => {
    const s = await occupy()
    const taken = (s.address() as net.AddressInfo).port
    try {
      const p = await pickPort(taken)
      expect(p).not.toBe(taken)
      expect(RESERVED_PORTS).not.toContain(p)
      expect(p).toBeGreaterThan(0)
    } finally {
      await new Promise((r) => s.close(r))
    }
  })

  it('free preferred port is kept', async () => {
    const s = await occupy()
    const port = (s.address() as net.AddressInfo).port
    await new Promise((r) => s.close(r))
    expect(await pickPort(port)).toBe(port)
  })
})
