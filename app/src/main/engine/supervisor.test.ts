// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import { join } from 'node:path'
import { decodeError } from '../../shared/i18n/errors'
import { backoffDelay, Supervised } from './supervisor'
import { openLog } from './log-file'
import { fakeKill, fakeSpawn, isolateHome } from './fixtures'

let home: string
beforeEach(() => {
  home = isolateHome()
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

function setup(o: { health?: (() => Promise<boolean>) | null; startTimeoutMs?: number; exitOnKill?: boolean } = {}) {
  const sp = fakeSpawn()
  const k = fakeKill(o.exitOnKill ? { children: sp.children, exitOn: ['SIGTERM', 'SIGKILL'] } : {})
  let healthy = false
  const health = o.health === undefined ? async () => healthy : o.health
  const s = new Supervised({
    name: 'serve',
    cmd: '/x/engine',
    args: ['serve'],
    env: { A: '1' },
    cwd: home,
    logFile: join(home, 'logs', 'serve.log'),
    health,
    spawn: sp.spawn,
    kill: k.kill,
    now: () => Date.now(),
    startTimeoutMs: o.startTimeoutMs
  })
  return { s, sp, k, setHealthy: (v: boolean) => (healthy = v) }
}

const last = <T>(a: T[]): T => a[a.length - 1]

describe('Supervised', () => {
  it('starts and becomes running when health turns true', async () => {
    const { s, sp, setHealthy } = setup()
    const p = s.start()
    expect(sp.calls).toHaveLength(1)
    expect(sp.calls[0]).toMatchObject({ cmd: '/x/engine', args: ['serve'], cwd: home, detached: true })
    expect(s.state()).toBe('starting')
    await vi.advanceTimersByTimeAsync(1500)
    expect(s.state()).toBe('starting')
    setHealthy(true)
    await vi.advanceTimersByTimeAsync(500)
    await p
    expect(s.state()).toBe('running')
  })

  it('a null health counts as running 1 s after spawn', async () => {
    const { s } = setup({ health: null })
    const p = s.start()
    await vi.advanceTimersByTimeAsync(999)
    expect(s.state()).toBe('starting')
    await vi.advanceTimersByTimeAsync(1)
    await p
    expect(s.state()).toBe('running')
  })

  it('backoffDelay is 1s doubling, capped at 60s', () => {
    expect([0, 1, 2, 3, 4, 5, 6, 7].map(backoffDelay)).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000])
  })

  it('crash schedules restarts with the backoff delays', async () => {
    const { s, sp } = setup()
    const p = s.start().catch((e) => e)
    const spawnedAt: number[] = [Date.now()]
    for (let i = 0; i < 5; i++) {
      last(sp.children).exit(1)
      if (i === 4) break
      const before = sp.children.length
      while (sp.children.length === before) await vi.advanceTimersByTimeAsync(250)
      spawnedAt.push(Date.now())
    }
    const delays = spawnedAt.slice(1).map((t, i) => t - spawnedAt[i])
    // The poll step is 250 ms: each measured delay is the backoff delay rounded up to it.
    expect(delays).toEqual([1000, 2000, 4000, 8000])
    expect(s.state()).toBe('degraded')
    expect(decodeError(await p)?.code).toBe('engine.childDegraded')
  })

  it('five failures within five minutes gives degraded and stops respawning', async () => {
    const { s, sp } = setup({ startTimeoutMs: 600_000 })
    void s.start().catch(() => undefined)
    for (let i = 0; i < 5; i++) {
      last(sp.children).exit(1)
      await vi.advanceTimersByTimeAsync(60_000)
    }
    expect(sp.calls).toHaveLength(5)
    expect(s.state()).toBe('degraded')
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(sp.calls).toHaveLength(5)
  })

  it('failures spread over more than five minutes never give degraded', async () => {
    const { s, sp } = setup({ startTimeoutMs: 600_000 })
    void s.start().catch(() => undefined)
    for (let i = 0; i < 8; i++) {
      last(sp.children).exit(1)
      await vi.advanceTimersByTimeAsync(120_000)
    }
    expect(s.state()).not.toBe('degraded')
    expect(sp.calls).toHaveLength(9)
  })

  it('retry from degraded resets and spawns', async () => {
    const { s, sp, setHealthy } = setup({ startTimeoutMs: 600_000 })
    void s.start().catch(() => undefined)
    for (let i = 0; i < 5; i++) {
      last(sp.children).exit(1)
      await vi.advanceTimersByTimeAsync(60_000)
    }
    expect(s.state()).toBe('degraded')
    s.retry()
    expect(sp.calls).toHaveLength(6)
    expect(s.state()).toBe('starting')
    // The counters were reset: the next crash waits the first delay again.
    last(sp.children).exit(1)
    await vi.advanceTimersByTimeAsync(999)
    expect(sp.calls).toHaveLength(6)
    await vi.advanceTimersByTimeAsync(1)
    expect(sp.calls).toHaveLength(7)
    setHealthy(true)
    await vi.advanceTimersByTimeAsync(500)
    expect(s.state()).toBe('running')
  })

  it('stop signals the process group and escalates to SIGKILL', async () => {
    const { s, sp, k, setHealthy } = setup()
    setHealthy(true)
    const p = s.start()
    await vi.advanceTimersByTimeAsync(500)
    await p
    const pid = sp.children[0].pid
    const stopped = s.stop()
    expect(k.calls).toEqual([[pid, 'SIGTERM']])
    await vi.advanceTimersByTimeAsync(19_999)
    expect(k.calls).toEqual([[pid, 'SIGTERM']])
    await vi.advanceTimersByTimeAsync(1)
    expect(k.calls).toEqual([[pid, 'SIGTERM'], [pid, 'SIGKILL']])
    sp.children[0].exit(null, 'SIGKILL')
    await stopped
    expect(s.state()).toBe('stopped')
  })

  it('stop with a 6 s grace escalates at 6000 ms', async () => {
    const { s, sp, k, setHealthy } = setup()
    setHealthy(true)
    const p = s.start()
    await vi.advanceTimersByTimeAsync(500)
    await p
    const pid = sp.children[0].pid
    const stopped = s.stop(6000)
    await vi.advanceTimersByTimeAsync(5999)
    expect(k.calls).toEqual([[pid, 'SIGTERM']])
    await vi.advanceTimersByTimeAsync(1)
    expect(k.calls).toEqual([[pid, 'SIGTERM'], [pid, 'SIGKILL']])
    // A child that ignores even SIGKILL (zombie, kill failed) does not hang the stop.
    await vi.advanceTimersByTimeAsync(2000)
    await stopped
    expect(s.state()).toBe('stopped')
  })

  it('exit during stop does not restart', async () => {
    const { s, sp } = setup({ health: null, exitOnKill: true })
    const p = s.start()
    await vi.advanceTimersByTimeAsync(1000)
    await p
    await s.stop()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(sp.calls).toHaveLength(1)
    expect(s.state()).toBe('stopped')
  })

  it('stop during backoff cancels the pending restart', async () => {
    const { s, sp, k } = setup()
    void s.start().catch(() => undefined)
    sp.children[0].exit(1)
    expect(s.state()).toBe('backoff')
    await s.stop()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(sp.calls).toHaveLength(1)
    // Only the leftover-group SIGTERM of the crash itself; the stop has nothing left to signal.
    expect(k.calls).toEqual([[sp.children[0].pid, 'SIGTERM']])
    expect(s.state()).toBe('stopped')
  })

  it('an unexpected exit signals the leftover process group', async () => {
    const { s, sp, k } = setup()
    void s.start().catch(() => undefined)
    sp.children[0].exit(1)
    expect(k.calls).toEqual([[sp.children[0].pid, 'SIGTERM']])
  })

  it('reports each spawn and exit to the hooks', async () => {
    const sp = fakeSpawn()
    const seen: string[] = []
    const s = new Supervised({
      name: 'gateway', cmd: '/x/engine', args: ['gateway', 'run'], env: {}, cwd: home, logFile: join(home, 'logs', 'g.log'), health: null,
      spawn: sp.spawn, kill: () => undefined,
      onSpawn: (pid, argv) => seen.push(`spawn ${pid} ${argv.join(' ')}`),
      onExit: (pid) => seen.push(`exit ${pid}`)
    })
    void s.start().catch(() => undefined)
    sp.children[0].exit(1)
    expect(seen).toEqual([`spawn ${sp.children[0].pid} /x/engine gateway run`, `exit ${sp.children[0].pid}`])
  })

  it('stop during start resolves the pending start and spawns nothing more', async () => {
    const { s, sp } = setup({ exitOnKill: true })
    const p = s.start()
    await vi.advanceTimersByTimeAsync(700)
    await s.stop()
    await expect(p).resolves.toBeUndefined()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(sp.calls).toHaveLength(1)
    expect(s.state()).toBe('stopped')
  })

  it('start times out with engine.startTimeout and enters backoff', async () => {
    const { s, sp, k } = setup({ startTimeoutMs: 5000 })
    const p = s.start().catch((e) => e)
    await vi.advanceTimersByTimeAsync(5000)
    expect(decodeError(await p)?.code).toBe('engine.startTimeout')
    expect(k.calls).toEqual([[sp.children[0].pid, 'SIGKILL']])
    expect(s.state()).toBe('backoff')
    await vi.advanceTimersByTimeAsync(1000)
    expect(sp.calls).toHaveLength(2)
  })

  it('three failed health polls while running count as a crash', async () => {
    const { s, sp, k, setHealthy } = setup()
    setHealthy(true)
    const p = s.start()
    await vi.advanceTimersByTimeAsync(500)
    await p
    setHealthy(false)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(s.state()).toBe('running')
    expect(k.calls).toEqual([])
    await vi.advanceTimersByTimeAsync(10_000)
    expect(k.calls).toEqual([[sp.children[0].pid, 'SIGKILL']])
    expect(s.state()).toBe('backoff')
    await vi.advanceTimersByTimeAsync(1000)
    expect(sp.calls).toHaveLength(2)
  })

  it('a health check that throws counts as a failed poll', async () => {
    let n = 0
    const { s, sp } = setup({ health: async () => (n++ === 0 ? true : Promise.reject(new Error('down'))) })
    const p = s.start()
    await vi.advanceTimersByTimeAsync(500)
    await p
    await vi.advanceTimersByTimeAsync(30_000)
    expect(s.state()).toBe('backoff')
    expect(sp.calls).toHaveLength(1)
  })

  it('60 s of running resets the backoff exponent', async () => {
    const { s, sp, setHealthy } = setup()
    setHealthy(true)
    void s.start()
    await vi.advanceTimersByTimeAsync(500)
    sp.children[0].exit(1) // 1st failure: 1000 ms
    await vi.advanceTimersByTimeAsync(1000)
    expect(sp.calls).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(500)
    expect(s.state()).toBe('running')
    sp.children[1].exit(1) // 2nd failure without a reset: 2000 ms
    await vi.advanceTimersByTimeAsync(2000)
    expect(sp.calls).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(500 + 60_000)
    sp.children[2].exit(1) // after 60 s running: back to 1000 ms
    await vi.advanceTimersByTimeAsync(1000)
    expect(sp.calls).toHaveLength(4)
  })

  it('emits state changes', async () => {
    const { s, sp } = setup({ health: null })
    const seen: string[] = []
    s.on('state', (st) => seen.push(st))
    void s.start()
    await vi.advanceTimersByTimeAsync(1000)
    sp.children[0].exit(1)
    expect(seen).toEqual(['starting', 'running', 'backoff'])
  })

  it('child stdout and stderr go to the log file', async () => {
    const { s, sp, setHealthy } = setup()
    setHealthy(true)
    const p = s.start()
    sp.children[0].stdout.write('hello out\n')
    sp.children[0].stderr.write('hello err\n')
    await vi.advanceTimersByTimeAsync(500)
    await p
    sp.children[0].exit(0)
    await vi.advanceTimersByTimeAsync(0)
    const text = fs.readFileSync(join(home, 'logs', 'serve.log'), 'utf8')
    expect(text).toContain('hello out')
    expect(text).toContain('hello err')
  })
})

describe('openLog', () => {
  it('appends and rotates at the size limit, keeping three old files', async () => {
    vi.useRealTimers()
    const file = join(home, 'l', 'x.log')
    fs.mkdirSync(join(home, 'l'))
    fs.writeFileSync(file, 'old\n')
    const w = openLog(file, { maxBytes: 10 })
    const write = (s: string) => new Promise<void>((r) => w.write(s, () => r()))
    await write('aaaaaa\n') // 4 + 7 > 10: rotate first
    expect(fs.readFileSync(`${file}.1`, 'utf8')).toBe('old\n')
    for (const ch of ['b', 'c', 'd', 'e']) await write(`${ch.repeat(9)}\n`)
    await new Promise<void>((r) => w.end(() => r()))
    expect(fs.readFileSync(file, 'utf8')).toBe('eeeeeeeee\n')
    expect(fs.readFileSync(`${file}.1`, 'utf8')).toBe('ddddddddd\n')
    expect(fs.readFileSync(`${file}.3`, 'utf8')).toBe('bbbbbbbbb\n')
    expect(fs.existsSync(`${file}.4`)).toBe(false)
  })
})
