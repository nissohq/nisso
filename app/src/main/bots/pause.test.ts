// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { AdminError } from '../admin/admin'
import { pauseBot, resumeBot, VERIFY_POLLS } from './pause'
import { fakeDeps } from './fakes.test-util'

/** The calls that change something (the state polls of `/api/profiles` left out). */
const writes = (calls: string[]) => calls.filter((c) => c !== 'profiles')

const JOBS = () => [
  { id: 'j1', name: 'Weekly source collection', profile: 'sage', enabled: true, state: 'scheduled' },
  { id: 'j2', name: 'Blog watch', profile: 'sage', enabled: true, state: 'scheduled' },
  { id: 'manual', name: 'Stopped by hand', profile: 'sage', enabled: false, state: 'paused' },
  { id: 'other', name: "Someone else's bot", profile: 'vesper', enabled: true, state: 'scheduled' }
]

describe('pauseBot', () => {
  it('stops the gateway, then pauses only the enabled jobs of that bot, then stores the pause', async () => {
    const f = fakeDeps({ jobs: JOBS() })
    const r = await pauseBot(f.deps, 'sage')
    expect(r).toEqual({ ok: true, life: { name: 'sage', paused: true, pausedAt: 1_000, pausedJobs: ['j1', 'j2'], gatewayRunning: false } })
    expect(writes(f.calls)).toEqual(['gatewayStop sage', 'cronJobs sage', 'cronPause j1 sage', 'cronPause j2 sage'])
    expect(f.prefs.get().pausedBots).toEqual({ sage: { at: 1_000, jobs: ['j1', 'j2'] } })
    expect(f.guard).toHaveBeenCalled()
  })

  it('a live session: nothing else happens, nothing is stored', async () => {
    const f = fakeDeps({ jobs: JOBS() })
    f.admin.gatewayStop.mockRejectedValueOnce(new AdminError('conflict', 'bots.liveSession'))
    const r = await pauseBot(f.deps, 'sage')
    expect(r).toEqual({ ok: false, reason: 'live-session', message: 'A live conversation would be cut off.' })
    expect(f.cron.cronPause).not.toHaveBeenCalled()
    expect(f.cron.cronJobs).not.toHaveBeenCalled()
    expect(f.prefs.set).not.toHaveBeenCalled()
  })

  it('interrupt=true is passed to the stop', async () => {
    const f = fakeDeps({ jobs: JOBS() })
    await pauseBot(f.deps, 'sage', true)
    expect(f.calls[0]).toBe('gatewayStop sage interrupt')
  })

  it('a failed stop (not 409) stores nothing', async () => {
    const f = fakeDeps({ jobs: JOBS() })
    f.admin.gatewayStop.mockRejectedValueOnce(new AdminError('http', 'admin.engineHttp', { status: 500 }))
    const r = await pauseBot(f.deps, 'sage')
    expect(r).toEqual({ ok: false, reason: 'http', message: 'The engine returned an error (500).' })
    expect(f.prefs.set).not.toHaveBeenCalled()
  })

  it('a partly failed cron pause stores the paused ones and names the failed job', async () => {
    const f = fakeDeps({ jobs: JOBS() })
    f.cron.cronPause.mockImplementation(async (id: string) => {
      if (id === 'j2') throw new AdminError('http', 'admin.engineHttp', { status: 500 })
    })
    const r = await pauseBot(f.deps, 'sage')
    expect(r.ok).toBe(false)
    expect(r.ok === false && r.message).toContain('Blog watch')
    expect(f.prefs.get().pausedBots).toEqual({ sage: { at: 1_000, jobs: ['j1'] } })
  })

  it('refuses the default profile without any call', async () => {
    const f = fakeDeps({ jobs: JOBS() })
    const r = await pauseBot(f.deps, 'default')
    expect(r).toEqual({ ok: false, reason: 'refused', message: 'The main assistant cannot be paused or deleted.' })
    expect(writes(f.calls)).toEqual([])
  })

  it('the dev guard refuses before any call', async () => {
    const f = fakeDeps({ jobs: JOBS() })
    f.guard.mockRejectedValueOnce(new AdminError('http', 'bots.devMockOnly'))
    const r = await pauseBot(f.deps, 'sage')
    expect(r).toEqual({ ok: false, reason: 'refused', message: 'In developer mode, only against the mock server.' })
    expect(writes(f.calls)).toEqual([])
  })

  it('an already paused bot is not paused twice', async () => {
    const f = fakeDeps({ jobs: JOBS(), paused: { sage: { at: 5, jobs: ['j1'] } } })
    const r = await pauseBot(f.deps, 'sage')
    expect(r).toEqual({ ok: true, life: { name: 'sage', paused: true, pausedAt: 5, pausedJobs: ['j1'], gatewayRunning: false } })
    expect(writes(f.calls)).toEqual([])
  })
})

describe('resumeBot', () => {
  it('starts the gateway, resumes only the stored jobs, then forgets the pause', async () => {
    const jobs = JOBS().map((j) => (j.id === 'j1' || j.id === 'j2' ? { ...j, enabled: false, state: 'paused' } : j))
    const f = fakeDeps({ jobs, paused: { sage: { at: 5, jobs: ['j1', 'j2'] } } })
    const r = await resumeBot(f.deps, 'sage')
    expect(r).toEqual({ ok: true, life: { name: 'sage', paused: false, pausedAt: null, pausedJobs: [], gatewayRunning: true } })
    expect(writes(f.calls)).toEqual(['gatewayStart sage', 'cronResume j1 sage', 'cronResume j2 sage'])
    expect(f.jobs.find((j) => j.id === 'manual')).toMatchObject({ enabled: false, state: 'paused' })
    expect(f.prefs.get().pausedBots).toEqual({})
  })

  it('an already served gateway counts as started', async () => {
    const f = fakeDeps({ jobs: JOBS(), paused: { sage: { at: 5, jobs: [] } } })
    f.admin.gatewayStart.mockResolvedValueOnce({ already: true })
    expect((await resumeBot(f.deps, 'sage')).ok).toBe(true)
  })

  it('skips a job deleted meanwhile (404)', async () => {
    const f = fakeDeps({ jobs: JOBS(), paused: { sage: { at: 5, jobs: ['gone', 'j1'] } } })
    const r = await resumeBot(f.deps, 'sage')
    expect(r.ok).toBe(true)
    expect(writes(f.calls)).toEqual(['gatewayStart sage', 'cronResume gone sage', 'cronResume j1 sage'])
    expect(f.prefs.get().pausedBots).toEqual({})
  })

  it('a failed gateway start leaves the pause stored', async () => {
    const f = fakeDeps({ jobs: JOBS(), paused: { sage: { at: 5, jobs: ['j1'] } } })
    f.admin.gatewayStart.mockRejectedValueOnce(new AdminError('http', 'admin.engineHttp', { status: 500 }))
    const r = await resumeBot(f.deps, 'sage')
    expect(r).toEqual({ ok: false, reason: 'http', message: 'The engine returned an error (500).' })
    expect(f.cron.cronResume).not.toHaveBeenCalled()
    expect(f.prefs.get().pausedBots).toEqual({ sage: { at: 5, jobs: ['j1'] } })
  })

  it('a job that fails to resume stays stored, so Resume can be retried', async () => {
    const f = fakeDeps({ jobs: JOBS(), paused: { sage: { at: 5, jobs: ['j1', 'j2'] } } })
    f.cron.cronResume.mockImplementation(async (id: string) => {
      if (id === 'j2') throw new AdminError('http', 'admin.engineHttp', { status: 500 })
    })
    const r = await resumeBot(f.deps, 'sage')
    expect(r.ok).toBe(false)
    expect(f.prefs.get().pausedBots).toEqual({ sage: { at: 5, jobs: ['j2'] } })
  })

  it('refuses the default profile', async () => {
    const f = fakeDeps()
    expect((await resumeBot(f.deps, 'default')).ok).toBe(false)
    expect(writes(f.calls)).toEqual([])
  })

  it('a refused start (no host gateway) still undoes the pause, and warns in Hungarian', async () => {
    const f = fakeDeps({ jobs: JOBS(), paused: { sage: { at: 5, jobs: ['j1'] } } })
    f.admin.gatewayStart.mockRejectedValueOnce(new AdminError('refused', 'bots.gatewayNoOwn', {}, 'Profile does not get a gateway of its own'))
    const r = await resumeBot(f.deps, 'sage')
    expect(r.ok).toBe(true)
    expect(r.ok && r.warn).toContain('No separate gateway starts')
    expect(r.ok && r.warn).not.toContain('Profile does not')
    expect(r.ok && r.life.gatewayRunning).toBe(false)
    expect(f.prefs.get().pausedBots).toEqual({})
  })

  it('a start the gateway never follows: resumed, but with a warning instead of "is working again"', async () => {
    const f = fakeDeps({ jobs: JOBS(), paused: { sage: { at: 5, jobs: [] } } })
    f.admin.gatewayStart.mockImplementationOnce(async () => ({ already: false })) // spawned, but the child refused
    const r = await resumeBot(f.deps, 'sage')
    expect(r.ok && r.warn).toMatch(/did not start/)
    expect(f.admin.profiles.mock.calls.length).toBe(VERIFY_POLLS)
  })
})

describe('pause verification and serialisation', () => {
  it('a stop the gateway never follows: the pause is kept, with an honest warning', async () => {
    const f = fakeDeps({ jobs: JOBS() })
    f.admin.gatewayStop.mockImplementationOnce(async () => undefined) // spawned, still running
    const r = await pauseBot(f.deps, 'vesper')
    expect(r.ok).toBe(true)
    expect(r.ok && r.warn).toMatch(/still shows/)
    expect(r.ok && r.life.gatewayRunning).toBe(true)
  })

  it('a refusal (not a live session) is not offered as an interrupt question', async () => {
    const f = fakeDeps({ jobs: JOBS() })
    f.admin.gatewayStop.mockRejectedValueOnce(new AdminError('refused', 'bots.gatewayStopRefused', {}, 'standalone rescan'))
    const r = await pauseBot(f.deps, 'vesper')
    expect(r).toEqual({ ok: false, reason: 'refused', message: "The engine did not allow stopping the bot's gateway.", detail: 'standalone rescan' })
    expect(f.prefs.set).not.toHaveBeenCalled()
  })

  it('two pauses at once: the second waits, and the stored job list keeps every paused job', async () => {
    const f = fakeDeps({ jobs: JOBS() })
    const [a, b] = await Promise.all([pauseBot(f.deps, 'sage'), pauseBot(f.deps, 'sage')])
    expect(a.ok && b.ok).toBe(true)
    expect(writes(f.calls).filter((c) => c.startsWith('gatewayStop'))).toHaveLength(1)
    expect(f.prefs.get().pausedBots.sage.jobs).toEqual(['j1', 'j2'])
  })

  it('pause, then Undo while the pause is still running: the resume waits and brings back every job', async () => {
    const f = fakeDeps({ jobs: JOBS() })
    const p = pauseBot(f.deps, 'sage')
    const r = resumeBot(f.deps, 'sage')
    await Promise.all([p, r])
    expect(f.jobs.filter((j) => j.id === 'j1' || j.id === 'j2').map((j) => j.state)).toEqual(['scheduled', 'scheduled'])
    expect(f.prefs.get().pausedBots).toEqual({})
    const w = writes(f.calls)
    expect(w.indexOf('gatewayStart sage')).toBeGreaterThan(w.indexOf('cronPause j2 sage'))
  })

  it('an entry stored meanwhile is merged, never shortened', async () => {
    const f = fakeDeps({ jobs: JOBS() })
    f.cron.cronJobs.mockImplementationOnce(async () => {
      f.prefs.set({ pausedBots: { sage: { at: 1, jobs: ['older'] } } })
      return JOBS() as never
    })
    await pauseBot(f.deps, 'sage')
    expect(f.prefs.get().pausedBots.sage.jobs).toEqual(['older', 'j1', 'j2'])
  })
})
