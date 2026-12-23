// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'
import { EngineHttpError } from '../engine-api/http'
import { createCronAdmin, TRIGGER_WAIT_MS } from './cron'

type Call = { method: string; path: string; body?: unknown; query?: Record<string, unknown> }

const JOB = { id: 'j1', name: 'N', prompt: 'p', schedule: { kind: 'cron', expr: '0 9 * * *', display: '0 9 * * *' }, enabled: true }

function fakeHttp() {
  const calls: Call[] = []
  const answer = (c: Call): unknown => {
    if (c.method === 'GET' && c.path === '/api/cron/jobs') return [JOB]
    if (c.method === 'GET' && c.path.endsWith('/runs')) return { runs: [{ id: 'r1', source: 'session' }], limit: 20 }
    if (c.method === 'GET') return JOB
    return { ok: true }
  }
  const get = vi.fn(async (path: string, query?: Record<string, unknown>) => {
    const c = { method: 'GET', path, query }
    calls.push(c)
    return answer(c)
  })
  const send = vi.fn(async (method: string, path: string, body?: unknown, query?: Record<string, unknown>) => {
    const c = { method, path, body, query }
    calls.push(c)
    return answer(c)
  })
  return { http: { get, send } as never, calls }
}

/** The calls without the look at whose job it is, which each per-job action begins with. */
const acts = (calls: Call[]) => calls.filter((c) => !(c.method === 'GET' && c.path === '/api/cron/jobs/j1'))

async function runAll(a: ReturnType<typeof createCronAdmin>, P: string) {
  await a.cronJobs(P)
  await a.cronRuns('j1', 5, P)
  await a.cronCreate({ schedule: '0 9 * * *' }, P)
  await a.cronUpdate('j1', { name: 'x' }, P)
  await a.cronPause('j1', P)
  await a.cronResume('j1', P)
  await a.cronTrigger('j1', P)
  await a.cronCancel('j1', P)
  await a.cronDelete('j1', P)
}

describe('CronAdmin', () => {
  it('each call hits the documented route with the profile query', async () => {
    const { http, calls } = fakeHttp()
    await runAll(createCronAdmin(http), 'nim')
    expect(acts(calls).map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /api/cron/jobs',
      'GET /api/cron/jobs/j1/runs',
      'POST /api/cron/jobs',
      'PUT /api/cron/jobs/j1',
      'POST /api/cron/jobs/j1/pause',
      'POST /api/cron/jobs/j1/resume',
      'POST /api/cron/jobs/j1/trigger',
      'POST /api/cron/jobs/j1/cancel',
      'DELETE /api/cron/jobs/j1'
    ])
    for (const c of calls) expect(c.query).toMatchObject({ profile: 'nim' })
    expect(calls[1].query).toMatchObject({ limit: 5 })
  })

  it('cronJobs returns the bare array and defaults to profile=all', async () => {
    const { http, calls } = fakeHttp()
    expect(await createCronAdmin(http).cronJobs()).toEqual([JOB])
    expect(calls[0].query).toEqual({ profile: 'all' })
  })

  it('cronRuns unwraps its envelope', async () => {
    const { http } = fakeHttp()
    const a = createCronAdmin(http)
    expect(await a.cronRuns('j1', undefined, 'nim')).toEqual([{ id: 'r1', source: 'session' }])
  })

  it('cronCreate posts the body and delivers to the app only', async () => {
    const { http, calls } = fakeHttp()
    const a = createCronAdmin(http)
    await a.cronCreate({ schedule: ' every 1h ', name: 'N', prompt: 'P' }, 'nim')
    expect(calls[0].body).toEqual({ schedule: 'every 1h', name: 'N', prompt: 'P', deliver: 'local' })
    // Nisso has no messaging channels: a channel from the window or the phone does not get through.
    await a.cronCreate({ schedule: '0 9 * * *', deliver: 'telegram', failure_deliver: 'discord' } as never, 'nim')
    expect(calls[1].body).toEqual({ schedule: '0 9 * * *', deliver: 'local' })
  })

  it('cronUpdate sends a delivery to the app only; a cleared failure delivery stays cleared', async () => {
    const { http, calls } = fakeHttp()
    const a = createCronAdmin(http)
    await a.cronUpdate('j1', { deliver: 'origin', failure_deliver: 'telegram:1' }, 'nim')
    await a.cronUpdate('j1', { failure_deliver: '' }, 'nim')
    await a.cronUpdate('j1', { name: 'x' }, 'nim')
    expect(acts(calls).map((c) => c.body)).toEqual([
      { updates: { deliver: 'local', failure_deliver: 'local' } },
      { updates: { failure_deliver: '' } },
      { updates: { name: 'x' } }
    ])
  })

  it('cronCreate throws on empty schedule and does not call http', async () => {
    const { http, calls } = fakeHttp()
    const a = createCronAdmin(http)
    await expect(a.cronCreate({ schedule: '   ' }, 'nim')).rejects.toThrow(/admin\.scheduleRequired/)
    await expect(a.cronCreate({} as never, 'nim')).rejects.toThrow()
    expect(calls).toHaveLength(0)
  })

  it('cronUpdate puts {updates} to the id route', async () => {
    const { http, calls } = fakeHttp()
    await createCronAdmin(http).cronUpdate('j1', { name: 'new', enabled: false }, 'nim')
    expect(acts(calls)[0]).toMatchObject({ method: 'PUT', path: '/api/cron/jobs/j1', body: { updates: { name: 'new', enabled: false } } })
  })

  it('cronPause/Resume/Trigger/Cancel post to the right action route; cronDelete deletes', async () => {
    const { http, calls } = fakeHttp()
    const a = createCronAdmin(http)
    await a.cronPause('j1', 'nim')
    await a.cronResume('j1', 'nim')
    await a.cronTrigger('j1', 'nim')
    await a.cronCancel('j1', 'nim')
    await a.cronDelete('j1', 'nim')
    expect(acts(calls).map((c) => `${c.method} ${c.path}`)).toEqual([
      'POST /api/cron/jobs/j1/pause',
      'POST /api/cron/jobs/j1/resume',
      'POST /api/cron/jobs/j1/trigger',
      'POST /api/cron/jobs/j1/cancel',
      'DELETE /api/cron/jobs/j1'
    ])
  })

  it('no cron call targets a non-whitelisted endpoint', async () => {
    const { http, calls } = fakeHttp()
    await runAll(createCronAdmin(http), 'nim')
    const allowed = [
      /^GET \/api\/cron\/jobs$/,
      /^GET \/api\/cron\/jobs\/[^/]+$/,
      /^GET \/api\/cron\/jobs\/[^/]+\/runs$/,
      /^POST \/api\/cron\/jobs$/,
      /^PUT \/api\/cron\/jobs\/[^/]+$/,
      /^POST \/api\/cron\/jobs\/[^/]+\/(pause|resume|trigger|cancel)$/,
      /^DELETE \/api\/cron\/jobs\/[^/]+$/
    ]
    for (const c of calls) expect(allowed.some((r) => r.test(`${c.method} ${c.path}`)), `${c.method} ${c.path}`).toBe(true)
  })
})

describe('cronTrigger', () => {
  const started = (send: () => Promise<unknown>) => createCronAdmin({ get: vi.fn(async () => JOB), send: vi.fn(send) } as never).cronTrigger('j1', 'nim')

  it('a long run counts as started, and its late timeout is no error', async () => {
    vi.useFakeTimers()
    try {
      let fail: (e: Error) => void = () => {}
      let done = false
      const p = started(() => new Promise((_r, reject) => (fail = reject))).then(() => (done = true))
      await vi.advanceTimersByTimeAsync(TRIGGER_WAIT_MS - 1)
      expect(done).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await p
      fail(new Error('The operation was aborted due to timeout'))
      await vi.advanceTimersByTimeAsync(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a refusal and an engine that is not there are still errors', async () => {
    await expect(started(async () => { throw new EngineHttpError(409, '{"detail":"Job is already running"}') })).rejects.toThrow()
    await expect(started(async () => { throw new Error('connect ECONNREFUSED') })).rejects.toThrow('ECONNREFUSED')
  })
})

describe('cronJobs and shares', () => {
  it('lists no job of a share, keeps one of share-anna', async () => {
    const jobs = [{ id: 'a', profile: 'kira' }, { id: 'b', profile: 'share-0123456789abcdef' }, { id: 'c', profile: 'share-anna' }]
    const http = { get: vi.fn(async () => jobs) } as never
    expect((await createCronAdmin(http).cronJobs('all')).map((j) => j.id)).toEqual(['a', 'c'])
  })
})

describe("a share's jobs", () => {
  const SHARE = 'share-0123456789abcdef'
  const each = (a: ReturnType<typeof createCronAdmin>, profile: string) => [
    () => a.cronUpdate('j1', {}, profile), () => a.cronPause('j1', profile), () => a.cronResume('j1', profile),
    () => a.cronTrigger('j1', profile), () => a.cronCancel('j1', profile), () => a.cronDelete('j1', profile), () => a.cronMove('j1', 'vps', profile)
  ]

  // The engine takes the profile as a hint: it acts on the job in whichever profile it finds it.
  it('are refused as if there were none, whatever profile the caller names', async () => {
    for (const profile of [SHARE, SHARE.toUpperCase(), 'default']) {
      const http = { get: vi.fn(async () => ({ ...JOB, profile: SHARE })), send: vi.fn() }
      for (const f of each(createCronAdmin(http as never), profile)) await expect(f()).rejects.toThrow(/admin\.notFound/)
      expect(http.send).not.toHaveBeenCalled()
    }
  })

  it('nobody makes one', async () => {
    const http = { get: vi.fn(), send: vi.fn() }
    await expect(createCronAdmin(http as never).cronCreate({ schedule: '0 9 * * *' }, SHARE)).rejects.toThrow(/admin\.notFound/)
    expect(http.send).not.toHaveBeenCalled()
  })

  const byName = (jobs: unknown[]) => ({
    get: vi.fn(async (path: string) => {
      if (path === '/api/cron/jobs') return jobs
      throw new EngineHttpError(404, '')
    }),
    send: vi.fn(async () => ({}))
  })

  // The engine finds a job by its name too, though its GET finds it only by its id.
  it('are refused by their name too', async () => {
    const http = byName([{ ...JOB, id: 'x', name: 'j1', profile: SHARE }, { ...JOB, id: 'y', name: 'other', profile: 'default' }])
    for (const f of each(createCronAdmin(http as never), 'default')) await expect(f()).rejects.toThrow(/admin\.notFound/)
    expect(http.send).not.toHaveBeenCalled()
    expect(http.get).toHaveBeenCalledWith('/api/cron/jobs', { profile: 'all' })
  })

  it("a name that a share and the named bot both use is the bot's", async () => {
    const jobs = [{ ...JOB, id: 'x', name: 'j1', profile: SHARE }, { ...JOB, id: 'y', name: 'j1', profile: 'kira' }]
    const http = byName(jobs)
    await createCronAdmin(http as never).cronPause('j1', 'kira')
    expect(http.send).toHaveBeenCalledTimes(1)
    await expect(createCronAdmin(byName(jobs) as never).cronPause('j1', 'alfa')).rejects.toThrow(/admin\.notFound/)
  })

  it('a job the look does not find goes to the engine as before, whose answer counts', async () => {
    const http = byName([{ ...JOB, id: 'x', name: 'other', profile: SHARE }])
    await createCronAdmin(http as never).cronPause('j1', 'share-anna')
    expect(http.send).toHaveBeenCalledTimes(1)
  })

  it('a look that fails lets nothing through', async () => {
    const fail = (status: number) => async () => { throw new EngineHttpError(status, '') }
    const gets = [fail(500), async () => { throw new Error('ECONNREFUSED') }, async (path: string) => fail(path === '/api/cron/jobs' ? 503 : 404)()]
    for (const get of gets) {
      const http = { get, send: vi.fn() }
      for (const f of each(createCronAdmin(http as never), 'default')) await expect(f()).rejects.toThrow()
      expect(http.send).not.toHaveBeenCalled()
    }
  })
})

describe('a job the other machine runs (phase 3)', () => {
  it('is listed with the owner pause and where it runs; pause/resume and enabled are kept by the sync, not sent', async () => {
    const { setCronHook } = await import('../../core/sync/guard')
    const owner: Record<string, boolean> = {}
    setCronHook({ elsewhere: (_p, id) => (id === 'j1' ? { on: 'vps', paused: owner[id] ?? false } : null), homeOf: () => 'vps', ownerPause: (_p, id, paused) => (id === 'j1' ? ((owner[id] = paused), true) : false), move: async () => undefined, runHere: async () => undefined, moveHere: async () => undefined })
    try {
      const { http, calls } = fakeHttp()
      const c = createCronAdmin(http)
      expect((await c.cronJobs())[0]).toMatchObject({ enabled: true, state: 'scheduled', runs_on: 'vps', owner_paused: false, next_run_at: null })
      await c.cronPause('j1')
      expect(calls.some((x) => x.path.endsWith('/pause'))).toBe(false)
      expect((await c.cronJobs())[0]).toMatchObject({ enabled: false, state: 'paused' })
      await c.cronUpdate('j1', { enabled: true, prompt: 'x' } as never)
      expect(owner.j1).toBe(false)
      expect(calls.find((x) => x.method === 'PUT')?.body).toEqual({ updates: { prompt: 'x' } })
    } finally {
      setCronHook(null)
    }
  })

  it('a job that runs here says so from its home; one without a home says nothing', async () => {
    const { setCronHook } = await import('../../core/sync/guard')
    let home: 'mac' | 'vps' | null = 'mac'
    setCronHook({ elsewhere: () => null, homeOf: () => home, ownerPause: () => false, move: async () => undefined, runHere: async () => undefined, moveHere: async () => undefined })
    try {
      const c = createCronAdmin(fakeHttp().http)
      expect((await c.cronJobs())[0]).toMatchObject({ enabled: true, runs_on: 'mac' })
      home = null
      expect((await c.cronJobs())[0]).not.toHaveProperty('runs_on')
    } finally {
      setCronHook(null)
    }
  })

  it('a job on its way to another machine is listed as moving, with the machine it goes to; the flag never reaches the engine', async () => {
    const { setCronHook } = await import('../../core/sync/guard')
    let moving = true
    // Held here for the handover: the sync's elsewhere says so, the home is already this machine.
    setCronHook({ elsewhere: () => ({ on: 'vps', paused: false }), homeOf: () => 'vps', moving: () => moving, ownerPause: () => false, move: async () => undefined, runHere: async () => undefined, moveHere: async () => undefined })
    try {
      const { http, calls } = fakeHttp()
      const c = createCronAdmin(http)
      expect((await c.cronJobs())[0]).toMatchObject({ runs_on: 'vps', moving: true })
      moving = false
      expect((await c.cronJobs())[0]).not.toHaveProperty('moving')
      await c.cronUpdate('j1', { prompt: 'x', moving: true, runs_on: 'mac' } as never)
      expect(calls.find((x) => x.method === 'PUT')?.body).toEqual({ updates: { prompt: 'x' } })
    } finally {
      setCronHook(null)
    }
  })
})

describe('moving a job (task 8)', () => {
  it('without a paired machine it is refused with cron.move.unpaired; with one it goes to the sync, after the look at whose job it is', async () => {
    const { setCronHook } = await import('../../core/sync/guard')
    const c = createCronAdmin(fakeHttp().http)
    await expect(c.cronMove('j1', 'vps', 'nim')).rejects.toMatchObject({ errorCode: 'cron.move.unpaired' })
    const moved: unknown[] = []
    setCronHook({ elsewhere: () => null, homeOf: () => 'mac', ownerPause: () => false, move: async (...a) => void moved.push(a), runHere: async () => undefined, moveHere: async () => undefined })
    try {
      const { http, calls } = fakeHttp()
      await createCronAdmin(http).cronMove('j1', 'vps', 'nim')
      expect(moved).toEqual([['nim', 'j1', 'vps']])
      expect(calls.map((x) => `${x.method} ${x.path}`)).toEqual(['GET /api/cron/jobs/j1'])
      await createCronAdmin(http).cronMove('j1', 'mac')
      expect(moved[1]).toEqual(['default', 'j1', 'mac'])
      // A share's job is not the owner's to move; nor a machine that is not one.
      await expect(createCronAdmin(http).cronMove('j1', 'vps', 'share-0123456789abcdef')).rejects.toThrow()
      await expect(createCronAdmin(http).cronMove('j1', 'pc' as never)).rejects.toThrow()
      expect(moved).toHaveLength(2)
    } finally {
      setCronHook(null)
    }
  })
})

describe('cronUpdate with a schedule', () => {
  it('sends the time zone and the grace after it: the engine may fail on them together', async () => {
    const { http, calls } = fakeHttp()
    await createCronAdmin(http).cronUpdate('j1', { name: 'x', schedule: '0 8 * * *', grace_minutes: 60 } as never)
    expect(calls.filter((c) => c.method === 'PUT').map((c) => c.body)).toEqual([{ updates: { name: 'x', schedule: '0 8 * * *' } }, { updates: { grace_minutes: 60 } }])
  })
})
