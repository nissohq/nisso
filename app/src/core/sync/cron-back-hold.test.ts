// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AWAY_MS, BACK_HOLD_REASON, STALE_HOLD_MS, countBackHolds, dropHeldRunTime, holdMissedAtStart, isBackHeld, releaseBackHolds, type CronLock } from './cron-back-hold'
import { HANDOVER_WAIT_MS } from './cron-sync'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})
const tmp = () => {
  const d = fs.mkdtempSync(join(os.tmpdir(), 'back-hold-'))
  dirs.push(d)
  return d
}

const NOW = Date.UTC(2026, 11, 19, 19, 11)
const MIN = 60_000
const HOUR = 60 * MIN
const iso = (ms: number) => new Date(ms).toISOString()
const cronJob = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  name: id,
  schedule: { kind: 'cron', expr: '0 * * * *', display: '0 * * * *' },
  enabled: true,
  state: 'scheduled',
  paused_at: null,
  paused_reason: null,
  next_run_at: iso(NOW - 4 * MIN),
  ...over
})

const cronDir = (home: string, profile: string) => (profile === 'default' ? join(home, 'cron') : join(home, 'profiles', profile, 'cron'))
/** The bots' jobs, and when each bot's gateway ticker last ticked (the engine's `cron/ticker_heartbeat`; null: never). */
function homeWith(jobs: Record<string, Record<string, unknown>[]>, beat: Record<string, number | null> = {}) {
  const home = tmp()
  for (const [profile, list] of Object.entries(jobs)) {
    const dir = cronDir(home, profile)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(join(dir, 'jobs.json'), JSON.stringify({ jobs: list, updated_at: 'kept' }))
    const at = profile in beat ? beat[profile] : NOW - 10 * MIN
    if (at !== null) fs.writeFileSync(join(dir, 'ticker_heartbeat'), `${at / 1000} 4242`)
  }
  return home
}
const read = (home: string, profile = 'default') =>
  JSON.parse(fs.readFileSync(join(cronDir(home, profile), 'jobs.json'), 'utf8')) as { jobs: Record<string, unknown>[]; updated_at: string }
const byId = (home: string, profile = 'default') => Object.fromEntries(read(home, profile).jobs.map((j) => [j.id as string, j]))
const passLock: CronLock = async (_d, fn) => fn()
const opts = (home: string, profiles: string[], over: Partial<Parameters<typeof holdMissedAtStart>[0]> = {}) => ({ home, profiles, now: NOW, lock: passLock, log: () => undefined, ...over })

describe('B7: a machine back from being away holds the runs it missed before its gateway starts', () => {
  it('away (its ticker silent for the handover wait or more): every due running recurring job is held, a short outage too; the run time is kept', async () => {
    expect(AWAY_MS).toBe(HANDOVER_WAIT_MS)
    const jobs = [
      // Due 4 minutes ago, under the missed grace: the owner may still have moved it from its menu.
      cronJob('due'),
      cronJob('every', { schedule: { kind: 'interval', minutes: 5, display: 'every 5m' }, next_run_at: iso(NOW - 1 * MIN) }),
      cronJob('later', { next_run_at: iso(NOW + MIN) }),
      cronJob('owner', { enabled: false, state: 'paused', paused_at: iso(NOW - HOUR), paused_reason: 'mine' }),
      cronJob('once', { schedule: { kind: 'once', run_at: iso(NOW - HOUR) } })
    ]
    const home = homeWith({ default: jobs, ops: [cronJob('o1', { next_run_at: iso(NOW - 3 * HOUR) })] }, { ops: null })
    const locked: [string, number][] = []
    const r = await holdMissedAtStart(opts(home, ['default', 'ops'], { lock: async (dir, fn, waitSec) => (locked.push([dir, waitSec]), fn()) }))
    expect(r).toEqual({ held: 3, released: 0 })
    expect(locked.map(([d]) => d)).toEqual([cronDir(home, 'default'), cronDir(home, 'ops')])
    const j = byId(home)
    for (const id of ['due', 'every']) {
      expect(j[id], id).toMatchObject({ enabled: false, state: 'paused', paused_at: iso(NOW), paused_reason: BACK_HOLD_REASON })
      expect(isBackHeld(j[id]), id).toBe(true)
    }
    // The run time stays: a resume keeps it due, and the engine's own late / catch-up rule decides.
    expect(j.due.next_run_at).toBe(iso(NOW - 4 * MIN))
    for (const id of ['later', 'owner', 'once']) expect(j[id], id).toEqual(jobs.find((x) => x.id === id))
    // A bot whose ticker never left a beat: away.
    expect(byId(home, 'ops').o1).toMatchObject({ paused_reason: BACK_HOLD_REASON })
    expect(read(home).updated_at).toBe('kept')
  })

  it('a normal restart (the ticker beat within the wait) holds nothing: no delay; except a job whose own grace is shorter than the outage', async () => {
    const jobs = [cronJob('due', { next_run_at: iso(NOW - 2 * MIN) }), cronJob('short', { grace_minutes: 1, next_run_at: iso(NOW - 2 * MIN) })]
    const home = homeWith({ default: jobs }, { default: NOW - 90_000 })
    expect(await holdMissedAtStart(opts(home, ['default']))).toEqual({ held: 1, released: 0 })
    // The Mac offers a job with a one-minute grace after a minute: that one may have been run there.
    expect(byId(home).short).toMatchObject({ paused_reason: BACK_HOLD_REASON })
    expect(byId(home).due).toEqual(jobs[0])
    const fresh = homeWith({ default: [cronJob('due', { next_run_at: iso(NOW - 2 * MIN) })] }, { default: NOW - 20_000 })
    const before = fs.readFileSync(join(cronDir(fresh, 'default'), 'jobs.json'), 'utf8')
    expect(await holdMissedAtStart(opts(fresh, ['default']))).toEqual({ held: 0, released: 0 })
    expect(fs.readFileSync(join(cronDir(fresh, 'default'), 'jobs.json'), 'utf8')).toBe(before)
  })

  it('M-B7a: a slot the engine took off the schedule and never claimed goes back as the run time (as the engine restores it), so resume keeps it due', async () => {
    const home = homeWith({ default: [cronJob('slot', { next_run_at: iso(NOW + 50 * MIN), pending_slot: { scheduled_at: iso(NOW - 10 * MIN), by: 'x' } })] })
    expect((await holdMissedAtStart(opts(home, ['default']))).held).toBe(1)
    const j = byId(home).slot
    expect(j).toMatchObject({ paused_reason: BACK_HOLD_REASON, next_run_at: iso(NOW - 10 * MIN) })
    expect(j).not.toHaveProperty('pending_slot')
  })

  it('B9: a stale hold is released only for a job whose last known home is here (or unknown), and its passed run time goes first', async () => {
    const hold = (id: string) => cronJob(id, { enabled: false, state: 'paused', paused_at: iso(NOW - STALE_HOLD_MS - MIN), paused_reason: BACK_HOLD_REASON, next_run_at: iso(NOW - HOUR), pending_slot: { scheduled_at: iso(NOW - 2 * HOUR) } })
    const home = homeWith({ default: [hold('here'), hold('away'), hold('unknown')] }, { default: NOW - 10_000 })
    const homes: Record<string, 'mac' | 'vps'> = { here: 'vps', away: 'mac' }
    const r = await holdMissedAtStart(opts(home, ['default'], { homeOf: (_p, id) => homes[id] ?? null }))
    expect(r).toEqual({ held: 0, released: 2 })
    const j = byId(home)
    expect(j.away).toMatchObject({ enabled: false, paused_reason: BACK_HOLD_REASON, next_run_at: iso(NOW - HOUR) })
    for (const id of ['here', 'unknown']) {
      expect(j[id], id).toMatchObject({ enabled: true, state: 'scheduled', paused_reason: null })
      // No passed run time: the engine computes the next one from now, it does not fire the old slot at once.
      expect(j[id], id).not.toHaveProperty('next_run_at')
      expect(j[id], id).not.toHaveProperty('pending_slot')
    }
  })

  it('N-R7: syncing, a stale hold is released only when the brain saved its sync state after the hold was made', async () => {
    const pausedAt = NOW - STALE_HOLD_MS - MIN
    const hold = cronJob('h', { enabled: false, state: 'paused', paused_at: iso(pausedAt), paused_reason: BACK_HOLD_REASON, next_run_at: iso(NOW + MIN) })
    const run = async (stateSavedAt: number | null) => {
      const home = homeWith({ default: [hold] }, { default: NOW - 10_000 })
      const r = await holdMissedAtStart(opts(home, ['default'], { homeOf: () => 'vps', stateSavedAt }))
      return { r, job: byId(home).h }
    }
    // The brain never saved since (down or crashing): its homes may be behind a move made in the last outage.
    expect((await run(pausedAt - MIN)).r.released).toBe(0)
    expect((await run(null)).job).toMatchObject({ paused_reason: BACK_HOLD_REASON })
    expect((await run(pausedAt + MIN)).r.released).toBe(1)
  })

  it('M-B7e: a hold older than STALE_HOLD_MS (the brain never released it) is resumed at the next start, as the engine resumes, run time kept', async () => {
    const stale = cronJob('stale', { enabled: false, state: 'paused', paused_at: iso(NOW - STALE_HOLD_MS - MIN), paused_reason: BACK_HOLD_REASON, next_run_at: iso(NOW + MIN) })
    const recent = cronJob('recent', { enabled: false, state: 'paused', paused_at: iso(NOW - MIN), paused_reason: BACK_HOLD_REASON, next_run_at: iso(NOW + MIN) })
    const home = homeWith({ default: [stale, recent] }, { default: NOW - 10_000 })
    const logs: string[] = []
    expect(await holdMissedAtStart(opts(home, ['default'], { log: (m) => logs.push(m) }))).toEqual({ held: 0, released: 1 })
    expect(byId(home).stale).toMatchObject({ enabled: true, state: 'scheduled', paused_at: null, paused_reason: null, next_run_at: iso(NOW + MIN) })
    expect(byId(home).recent).toEqual(recent)
    expect(logs.join('\n')).toMatch(/1 job\(s\) held too long/)
    expect(logs.join('\n')).not.toContain('stale')
  })

  it('M-B7e: where the two machines do not sync (any more), nothing is held and every hold left is resumed at once', async () => {
    const recent = cronJob('recent', { enabled: false, state: 'paused', paused_at: iso(NOW - MIN), paused_reason: BACK_HOLD_REASON })
    const home = homeWith({ default: [recent, cronJob('due')] })
    expect(await holdMissedAtStart(opts(home, ['default'], { holdNone: true }))).toEqual({ held: 0, released: 1 })
    expect(byId(home).recent).toMatchObject({ enabled: true, paused_reason: null })
    expect(byId(home).due).toMatchObject({ enabled: true, paused_reason: null })
  })

  it('a normal restart takes no lock at all (nothing to do: no wait)', async () => {
    const home = homeWith({ default: [cronJob('later', { next_run_at: iso(NOW + MIN) })] })
    let locks = 0
    await holdMissedAtStart(opts(home, ['default'], { lock: async (_d, fn) => (locks++, fn()) }))
    expect(locks).toBe(0)
  })

  it('M-B7c: one bad bot does not skip the others; the whole step keeps to its budget, each lock wait within what is left', async () => {
    const home = homeWith({ default: [cronJob('a')], ops: [cronJob('b')], late: [cronJob('c')], last: [cronJob('d')] })
    fs.writeFileSync(join(cronDir(home, 'ops'), 'jobs.json'), '{nope')
    let clock = 0
    const waits: number[] = []
    const r = await holdMissedAtStart(
      opts(home, ['default', '../evil', 'ops', 'late', 'last'], {
        budgetMs: 20_000,
        clock: () => clock,
        lock: async (dir, fn, waitSec) => {
          waits.push(waitSec)
          // A bot whose lock is held elsewhere: flock waits, then gives up.
          if (dir === cronDir(home, 'late')) {
            clock += waitSec * 1000
            throw new Error('flock timeout')
          }
          clock += 1000
          return fn()
        }
      })
    )
    expect(r.held).toBe(2)
    expect(byId(home, 'last').d).toMatchObject({ paused_reason: BACK_HOLD_REASON })
    expect(byId(home).a).toMatchObject({ paused_reason: BACK_HOLD_REASON })
    expect(fs.readFileSync(join(cronDir(home, 'ops'), 'jobs.json'), 'utf8')).toBe('{nope')
    expect(waits).toEqual([10, 10, 9])
    expect(clock).toBeLessThanOrEqual(20_000)
    expect(byId(home, 'late').c).toMatchObject({ enabled: true })
    // Under two seconds left: the rest is left to the engine's own rule, not waited for.
    clock = 0
    const more = await holdMissedAtStart(opts(homeWith({ default: [cronJob('a')] }), ['default'], { budgetMs: 1500, clock: () => clock }))
    expect(more.held).toBe(0)
  })

  it('M-B7b: the new file is written whole and synced before it replaces the old one (mode kept, no temp file left)', async () => {
    const home = homeWith({ default: [cronJob('a')] })
    const file = join(cronDir(home, 'default'), 'jobs.json')
    fs.chmodSync(file, 0o600)
    const synced: string[] = []
    await holdMissedAtStart(opts(home, ['default'], { fsync: (what) => synced.push(what) }))
    expect(synced).toEqual(['file', 'dir'])
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    expect(fs.readdirSync(cronDir(home, 'default')).sort()).toEqual(['jobs.json', 'ticker_heartbeat'])
  })

  it('a second start holds nothing more; a bot without jobs, or with a file it cannot read, is left alone', async () => {
    const home = homeWith({ default: [cronJob('late')] })
    fs.mkdirSync(join(home, 'profiles', 'empty'), { recursive: true })
    fs.mkdirSync(join(home, 'profiles', 'bad', 'cron'), { recursive: true })
    fs.writeFileSync(join(home, 'profiles', 'bad', 'cron', 'jobs.json'), '{nope')
    const o = opts(home, ['default', 'empty', 'bad'])
    expect((await holdMissedAtStart(o)).held).toBe(1)
    const before = fs.readFileSync(join(home, 'cron', 'jobs.json'), 'utf8')
    expect(await holdMissedAtStart({ ...o, now: NOW + MIN })).toEqual({ held: 0, released: 0 })
    expect(fs.readFileSync(join(home, 'cron', 'jobs.json'), 'utf8')).toBe(before)
    expect(fs.readFileSync(join(home, 'profiles', 'bad', 'cron', 'jobs.json'), 'utf8')).toBe('{nope')
    expect(fs.existsSync(join(home, 'profiles', 'empty', 'cron', 'jobs.json'))).toBe(false)
  })
})

describe('M-B7e: the brain without its sync side releases what the start step held', () => {
  const held = (id: string) => cronJob(id, { enabled: false, state: 'paused', paused_at: iso(NOW - MIN), paused_reason: BACK_HOLD_REASON })
  it('resumes every held job in jobs.json under the engine lock, as the engine resumes (run time kept); a bot it cannot lock is left for the next try', async () => {
    const home = homeWith({ default: [held('a'), cronJob('b')], ops: [held('c'), held('d')] })
    expect(countBackHolds(home, ['default', 'ops', '../bad'])).toBe(3)
    const lock: CronLock = async (dir, fn) => {
      if (dir === cronDir(home, 'ops')) throw new Error('flock timeout')
      return fn()
    }
    expect(await releaseBackHolds({ home, profiles: ['default', 'ops'], lock, log: () => undefined })).toEqual({ released: 1, left: 2 })
    expect(byId(home).a).toMatchObject({ enabled: true, state: 'scheduled', paused_at: null, paused_reason: null, next_run_at: iso(NOW - 4 * MIN) })
    expect(byId(home).b).toEqual(cronJob('b'))
    expect(byId(home, 'ops').c).toMatchObject({ enabled: false, paused_reason: BACK_HOLD_REASON })
  })

  it('N-R2: the owner paused the job after it was read: the owner\'s pause stays', async () => {
    const home = homeWith({ default: [held('a')] })
    const file = join(cronDir(home, 'default'), 'jobs.json')
    // The owner's pause (the engine's pause_job: its own reason) lands just before the lock is taken.
    const lock: CronLock = async (_d, fn) => {
      const data = JSON.parse(fs.readFileSync(file, 'utf8')) as { jobs: Record<string, unknown>[] }
      data.jobs[0] = { ...data.jobs[0], paused_at: iso(NOW), paused_reason: null }
      fs.writeFileSync(file, JSON.stringify(data))
      return fn()
    }
    expect(await releaseBackHolds({ home, profiles: ['default'], lock, log: () => undefined })).toEqual({ released: 0, left: 0 })
    expect(byId(home).a).toMatchObject({ enabled: false, state: 'paused', paused_reason: null })
  })
})

describe('the Mac ran the missed run: the held job loses its run time before it is resumed', () => {
  it('drops next_run_at and pending_slot under the lock only while the start step still holds it', async () => {
    const held = cronJob('h', { enabled: false, state: 'paused', paused_at: iso(NOW), paused_reason: BACK_HOLD_REASON, pending_slot: { scheduled_at: iso(NOW - MIN) } })
    const mine = cronJob('m', { enabled: false, state: 'paused', paused_at: iso(NOW), paused_reason: 'mine' })
    const home = homeWith({ default: [held, mine] })
    const locked: string[] = []
    const lock: CronLock = async (d, fn) => (locked.push(d), fn())
    expect(await dropHeldRunTime({ home, profile: 'default', id: 'h', lock })).toBe(true)
    expect(byId(home).h).not.toHaveProperty('next_run_at')
    expect(byId(home).h).not.toHaveProperty('pending_slot')
    expect(byId(home).h).toMatchObject({ enabled: false, paused_reason: BACK_HOLD_REASON })
    // The owner's pause (or a job gone): left as it is.
    expect(await dropHeldRunTime({ home, profile: 'default', id: 'm', lock })).toBe(false)
    expect(await dropHeldRunTime({ home, profile: 'default', id: 'gone', lock })).toBe(false)
    expect(byId(home).m).toEqual(mine)
    expect(locked).toEqual([cronDir(home, 'default'), cronDir(home, 'default'), cronDir(home, 'default')])
  })
})
