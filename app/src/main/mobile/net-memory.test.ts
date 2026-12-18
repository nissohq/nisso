// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Exec } from './tailscale'
import { NetMemory, readInUse } from './net-memory'

/** `/usr/sbin/netstat -m` on macOS 27, as it was on a quiet Mac. */
const REAL = `1504/2379 mbufs in use:
	952 mbufs allocated to data
	465 mbufs allocated to packet headers
	87 mbufs allocated to socket names and addresses
	875 mbufs allocated to caches
0/3888 mbuf 2KB clusters in use
0/2156 mbuf 4KB clusters in use
0/1274 mbuf 16KB clusters in use
46135 KB allocated to network (2.4% in use)
1110206441 requests for memory denied
`
const MB = 1e6
/** So much is in use, of a pool that has grown to 1 GB. */
const says = (bytes: number): string => REAL.replace('46135 KB allocated to network (2.4% in use)', `1000000 KB allocated to network (${((bytes / 1_024_000_000) * 100).toFixed(4)}% in use)`)

describe('what netstat says', () => {
  it('what is allocated, times the part of it that is in use', () => {
    expect(readInUse(REAL)).toBeCloseTo(46135 * 1024 * 0.024)
    expect(readInUse(REAL.replace('2.4%', '100%'))).toBe(46135 * 1024)
  })

  it.each([
    ['nothing', ''],
    ['another unit', REAL.replace('46135 KB', '45 MB')],
    ['other words', REAL.replace('allocated to network', 'of memory for the network')],
    ['no part in use', REAL.replace(' (2.4% in use)', '')],
    ['a number that is none', REAL.replace('2.4%', '2.4.1%')]
  ])('%s: not known', (_what, out) => {
    expect(readInUse(out)).toBeNull()
  })
})

describe('NetMemory', () => {
  let now: number
  let out: string | Error
  let clusters: string | Error
  let exec: ReturnType<typeof vi.fn<Exec>>
  let memory: NetMemory
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  const looks = () => exec.mock.calls.filter(([file]) => file.endsWith('netstat')).length
  const make = () => (memory = new NetMemory({ exec, most: 300 * MB, part: 0.35, now: () => now }))
  /** What the next one who asks hears, when so much is in use. */
  const at = (bytes: number): Promise<boolean> => {
    now += 60_000
    out = says(bytes)
    return memory.isFull()
  }

  beforeEach(() => {
    now = 1_000_000
    out = says(0)
    clusters = '262144\n'
    warn.mockClear()
    exec = vi.fn<Exec>(async (file) => {
      const answer = file.endsWith('sysctl') ? clusters : out
      if (answer instanceof Error) throw answer
      return { stdout: answer }
    })
    make()
  })

  it('full above 300 MB, and open again only below two thirds of it', async () => {
    expect(await at(299 * MB)).toBe(false)
    expect(await at(301 * MB)).toBe(true)
    expect(await at(201 * MB)).toBe(true)
    expect(await at(199 * MB)).toBe(false)
    expect(await at(299 * MB)).toBe(false)
    expect(exec.mock.calls.filter(([f]) => f.endsWith('netstat'))[0]).toEqual(['/usr/sbin/netstat', ['-m']])
    // What the Mac can have does not change.
    expect(exec.mock.calls.filter(([f]) => f.endsWith('sysctl'))).toEqual([['/usr/sbin/sysctl', ['-n', 'kern.ipc.nmbclusters']]])
  })

  it('on a Mac that can have less, at 35 % of that', async () => {
    clusters = '131072\n' // 442 MB
    expect(await at(154 * MB)).toBe(false)
    expect(await at(156 * MB)).toBe(true)
    expect(await at(104 * MB)).toBe(true)
    expect(await at(102 * MB)).toBe(false)
  })

  it.each([['fails', new Error('no')], ['says something else', 'what'], ['says 0', '0']])('when what the Mac can have %s: 300 MB, and it asks again', async (_what, answer) => {
    clusters = answer
    expect(await at(299 * MB)).toBe(false)
    expect(await at(301 * MB)).toBe(true)
    clusters = '131072'
    expect(await at(0)).toBe(false)
    expect(await at(156 * MB)).toBe(true)
  })

  it('whoever asks waits for a new look when the last one is older than a second, and never hears the old answer', async () => {
    expect(await at(301 * MB)).toBe(true)
    now += 1000
    out = says(0)
    expect(await memory.isFull()).toBe(true)
    expect(looks()).toBe(1)
    now += 1
    expect(await memory.isFull()).toBe(false)
    expect(looks()).toBe(2)
  })

  it('those who ask at the same time wait for one look together', async () => {
    out = says(301 * MB)
    expect(await Promise.all(Array.from({ length: 50 }, () => memory.isFull()))).toEqual(Array(50).fill(true))
    expect(looks()).toBe(1)
  })

  it('one look is good for 128 files, also within the second and for those who wait', async () => {
    await Promise.all(Array.from({ length: 128 }, () => memory.isFull()))
    expect(looks()).toBe(1)
    out = says(301 * MB)
    expect(await memory.isFull()).toBe(true)
    expect(looks()).toBe(2)
    make()
    exec.mockClear()
    await Promise.all(Array.from({ length: 300 }, () => memory.isFull()))
    expect(looks()).toBe(3)
  })

  it.each([
    ['fails', new Error('spawn netstat ENOENT')],
    ['says nothing', '']
  ])('when netstat %s nobody is refused, also when it was full before, and the log hears of it once a minute', async (_what, broken) => {
    expect(await at(301 * MB)).toBe(true)
    out = broken
    for (let i = 0; i < 30; i++) {
      now += 1500
      expect(await memory.isFull()).toBe(false)
    }
    expect(looks()).toBe(31)
    expect(warn).toHaveBeenCalledTimes(1)
    now += 20_000
    await memory.isFull()
    expect(warn).toHaveBeenCalledTimes(2)
  })

  it('a look that takes its whole time and fails lets those who waited through, and they do not wait again', async () => {
    exec.mockImplementation(async () => {
      now += 2000
      throw new Error('timed out')
    })
    expect(await Promise.all([memory.isFull(), memory.isFull()])).toEqual([false, false])
    expect(looks()).toBe(1)
  })

  it('whoever has left takes no place: the one who comes next waits for one look, not for eight', async () => {
    let left = false
    const gone = Array.from({ length: 1000 }, () => memory.isFull(() => left))
    left = true
    expect(await memory.isFull()).toBe(false)
    expect(looks()).toBe(1)
    // Nobody serves them.
    expect(await Promise.all(gone)).toEqual(Array(1000).fill(true))
    expect(looks()).toBe(1)
  })

  it('after a look that failed all who waited go through, however many', async () => {
    out = new Error('timed out')
    expect(await Promise.all(Array.from({ length: 300 }, () => memory.isFull()))).toEqual(Array(300).fill(false))
    expect(looks()).toBe(1)
  })

  it('a clock that is set back keeps no look fresh', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance'] })
    try {
      memory = new NetMemory({ exec, most: 300 * MB, part: 0.35 })
      out = says(301 * MB)
      expect(await memory.isFull()).toBe(true)
      out = says(0)
      vi.advanceTimersByTime(1500)
      vi.setSystemTime(Date.now() - 3600_000)
      expect(await memory.isFull()).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })
})
