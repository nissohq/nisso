// @vitest-environment node
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EngineHttpError } from '../../main/engine-api/http'
import { configSync } from './config-sync'
import { CRON_DEF_FIELDS, localHomeOf, cronSync, HANDOVER_WAIT_MS, intervalMs, jobDef, readCronState, scheduleText, type CronApi, type Selection } from './cron-sync'
import { cronSync as legacyCronSync } from './cron-sync.legacy.fixture'
import { openDocStore, wireDoc, type DocStore } from './doc-store'
import { BACK_HOLD_REASON, STALE_HOLD_MS, dropHeldRunTime, holdMissedAtStart } from './cron-back-hold'

const MAC = 'mac-1'
const VPS = 'vps-1'
const dirs: string[] = []
const stores: DocStore[] = []
afterEach(() => {
  for (const s of stores.splice(0)) s.close()
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})
const tmp = () => {
  const d = fs.mkdtempSync(join(os.tmpdir(), 'cron-'))
  dirs.push(d)
  return d
}

type Job = Record<string, unknown> & { id: string }
const HOUR = 3_600_000

/** A machine's engine cron, on its jobs.json, as the engine keeps it (ids are this machine's own). */
function fakeEngine(home: string, prefix: string, clock: () => number) {
  let n = 0
  const file = join(home, 'cron', 'jobs.json')
  const read = (): Job[] => {
    try {
      return (JSON.parse(fs.readFileSync(file, 'utf8')) as { jobs: Job[] }).jobs
    } catch {
      return []
    }
  }
  const write = (jobs: Job[]) => {
    fs.mkdirSync(join(home, 'cron'), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({ jobs }))
  }
  const sched = (s: string) => (s.startsWith('every ') ? { kind: 'interval', minutes: Number(s.slice(6, -1)), display: s } : { kind: 'cron', expr: s, display: s })
  const calls: string[] = []
  // As the engine does when a job needs a folder or a script that is not on this machine.
  const missing = new Set<string>()
  const tries: string[] = []
  const check = (b: Record<string, unknown>) => {
    if (b.workdir) tries.push(String(b.workdir))
    if (missing.has(String(b.workdir))) throw new EngineHttpError(400, 'no such folder')
  }
  const set = (id: string, f: (j: Job) => Job) => write(read().map((j) => (j.id === id ? f(j) : j)))
  // As the engine's dashboard route: a field it does not know is refused (400), never stored.
  const updatable = new Set<string>([...CRON_DEF_FIELDS, 'enabled'])
  const api: CronApi = {
    async create(_p, body) {
      if (Object.keys(body).some((k) => k === 'home' || k === 'homeEpoch')) throw new EngineHttpError(422, 'extra field')
      check(body)
      // A new id, as the engine's: never one that is there already.
      let id = `${prefix}${++n}`
      while (read().some((j) => j.id === id)) id = `${prefix}${++n}`
      const paused = body.paused === true
      const { paused: _x, schedule, repeat, ...rest } = body
      write([...read(), { id, ...rest, schedule: sched(String(schedule)), repeat: { times: repeat ?? null, completed: 0 }, enabled: !paused, state: paused ? 'paused' : 'scheduled', last_run_at: null }])
      calls.push(`create ${id}`)
      return id
    },
    async update(_p, id, u) {
      const unknown = Object.keys(u).filter((k) => !updatable.has(k))
      if (unknown.length) throw new EngineHttpError(400, `Cron job field(s) cannot be updated: ${unknown.join(', ')}`)
      check(u)
      calls.push(`update ${id} ${Object.keys(u).sort().join(',')}`)
      // As the engine (`_apply_schedule_update`): a paused job's run time is not recomputed.
      set(id, (j) => ({ ...j, ...u, ...(u.schedule ? { schedule: sched(String(u.schedule)), ...(j.state === 'paused' ? {} : { next_run_at: clock() }) } : {}) }))
    },
    async pause(_p, id) {
      calls.push(`pause ${id}`)
      set(id, (j) => ({ ...j, enabled: false, state: 'paused', paused_at: 'x', paused_reason: null }))
    },
    async resume(_p, id) {
      calls.push(`resume ${id}`)
      // As `resume_job`: a run time that passed stays due; none (or a future one) is computed from now.
      set(id, (j) => ({ ...j, enabled: true, state: 'scheduled', paused_at: null, paused_reason: null, ...(j.next_run_at ? {} : { next_run_at: clock() }) }))
    },
    async remove(_p, id) {
      calls.push(`remove ${id}`)
      write(read().filter((j) => j.id !== id))
    },
    // As the engine's dashboard route: a paused job is resumed to run (`force`), and stays resumed.
    async trigger(_p, id) {
      calls.push(`trigger ${id}`)
      set(id, (j) => ({ ...j, enabled: true, state: 'scheduled', paused_at: null }))
    }
  }
  return { api, read, write, calls, missing, tries, ran: (id: string, at: number) => set(id, (j) => ({ ...j, last_run_at: new Date(at).toISOString() })) }
}

function rig(versions: { mac?: 'new' | 'old'; vps?: 'new' | 'old' } = {}) {
  const store = openDocStore(tmp())
  stores.push(store)
  const key = randomBytes(32)
  let clock = Date.UTC(2026, 11, 12, 12)
  let active: { machine: string | null; epoch: number | null } = { machine: null, epoch: null }
  /** The other machine is on another version (its hello is skewed): the selection does not decide for homeless jobs. */
  const frozen = { mac: false, vps: false }
  /** The other machine speaks an older sync protocol (0.1.3): this one follows the old rule for every job. */
  const older = { mac: false, vps: false }
  /** `old`: a machine that runs the cron sync as released before job homes (not updated yet). */
  const machine = (self: string, prefix: string, version: 'new' | 'old' = 'new') => {
    const home = tmp()
    fs.mkdirSync(join(home, 'profiles'))
    const syncDir = tmp()
    const engine = fakeEngine(home, prefix, () => clock)
    const selfName = self === VPS ? 'vps' : 'mac'
    // No selection yet: the Mac runs the jobs.
    const selected = (): Selection => ({ self: (active.machine ?? MAC) === self, epoch: active.epoch, ...(frozen[selfName] ? { frozen: true } : {}), ...(older[selfName] ? { older: true } : {}) })
    const told: string[] = []
    /** The engine's cron lock is held elsewhere (flock gives up). */
    const lockBusy = { on: false }
    const events = { refused: (p: string, uid: string, name: string) => void told.push(`refused ${p}/${uid} ${name}`), settled: (p: string, uid: string) => void told.push(`settled ${p}/${uid}`), moveFailed: (p: string, uid: string, name: string) => void told.push(`moveFailed ${p}/${uid} ${name}`) }
    const open = (): ReturnType<typeof cronSync> =>
      version === 'old'
        ? (legacyCronSync({ syncDir, self, home: () => home, api: engine.api, selected, now: () => clock, log: () => undefined, events }) as unknown as ReturnType<typeof cronSync>)
        : cronSync({ syncDir, self, selfName, home: () => home, api: engine.api, selected, now: () => clock, log: () => undefined, events, triggerWaitMs: 20, dropRunTime: (p, id) => (lockBusy.on ? Promise.reject(new Error('flock timeout')) : dropHeldRunTime({ home, profile: p, id, lock: async (_d, fn) => fn() })) })
    let cron = open()
    const sync = configSync({
      syncDir,
      self,
      isVps: self === VPS,
      key,
      now: () => clock,
      hub: { push: async (at, f, ops) => store.push(self, at, f, ops), changes: async (s) => store.changes(s), mcpPlaces: async () => store.mcpPlaces(), doc: async (p) => wireDoc(store.doc(p)), now: () => clock },
      local: { home: () => home, profiles: () => ['default'], createProfile: async () => undefined, renameProfile: async () => undefined, virtualDocs: (p) => cron.virtualDocs(p), writeVirtual: (...a) => cron.writeVirtual(...a) }
    })
    const pass = async () => {
      await cron.retry(['default'])
      await sync.pass()
      if (await cron.gate(['default'])) await sync.pass()
    }
    /** The app is updated on this machine: the same state, the new cron sync. */
    const upgrade = () => {
      version = 'new'
      cron = open()
    }
    /** Put back to the release before job homes (the same state, the old cron sync). */
    const downgrade = () => {
      version = 'old'
      cron = open()
    }
    /** A protocol skew pauses every sync route: the gate alone, on what this machine has. */
    const gateOnly = async () => void (await cron.gate(['default']))
    /** The config pass alone, without the gate after it (the gate can come late, or fail). */
    const configPass = async () => void (await sync.pass())
    return { self, home, syncDir, engine, told, lockBusy, get cron() { return cron }, restart: () => void (cron = open()), upgrade, downgrade, gateOnly, pass, configPass }
  }
  const mac = machine(MAC, 'm', versions.mac)
  const vps = machine(VPS, 'v', versions.vps)
  return {
    store,
    mac,
    vps,
    select: (m: string, epoch: number) => (active = { machine: m, epoch }),
    freeze: (m: 'mac' | 'vps', on: boolean) => void (frozen[m] = on),
    olderPeer: (m: 'mac' | 'vps', on: boolean) => void (older[m] = on),
    tick: (ms: number) => (clock += ms),
    now: () => clock,
    /** The job's doc as the hub has it. */
    doc: (uid: string) => {
      const d = store.doc(`bot/default/cron/${uid}.json`)
      return d ? (JSON.parse(d.content.toString('utf8')) as Record<string, unknown>) : null
    },
    /** Which machines run the job of this name now (enabled in their engine). */
    running: (name: string) => [mac, vps].filter((m) => m.engine.read().some((j) => j.name === name && j.enabled !== false)).map((m) => (m === mac ? 'mac' : 'vps'))
  }
}

type Rig = ReturnType<typeof rig>
type Machine = Rig['mac']

/** What a move (a later step) writes: the job's home on this machine, one move more. */
function moveByHand(m: Machine, uid: string, to: 'mac' | 'vps') {
  const file = join(m.syncDir, 'cron-state.json')
  const st = (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}) as { homes?: Record<string, { home: string; epoch: number }> }
  st.homes ??= {}
  const was = st.homes[`default/${uid}`]
  st.homes[`default/${uid}`] = { home: to, epoch: (was?.epoch ?? 0) + 1 }
  fs.writeFileSync(file, JSON.stringify(st))
}

const job = (id: string, over: Partial<Job> = {}): Job => ({ id, name: 'Morning', prompt: 'Sum it up', schedule: { kind: 'cron', expr: '0 9 * * *', display: '0 9 * * *' }, deliver: 'local', repeat: { times: null, completed: 0 }, enabled: true, state: 'scheduled', last_run_at: null, next_run_at: 'x', ...over })

describe('cron on two machines (spec 2026-12-12 §16, phase 3)', () => {
  it('one job list: a job made on the Mac reaches the VPS held paused there by the sync; the definition only, not the run state', async () => {
    const r = rig()
    r.mac.engine.write([job('m1', { last_run_at: '2026-12-11T09:00:00Z' })])
    await r.mac.pass()
    await r.vps.pass()
    const v = r.vps.engine.read()
    expect(v).toHaveLength(1)
    expect(v[0]).toMatchObject({ name: 'Morning', prompt: 'Sum it up', enabled: false, state: 'paused', last_run_at: null })
    expect(r.vps.cron.elsewhere('default', v[0].id)).toEqual({ paused: false })
    expect(r.mac.cron.elsewhere('default', 'm1')).toBeNull()
    // The run state on the Mac changes every run: only its last run travels (spec 2026-12-18 decision 3), never the
    // job's doc.
    const jobDoc = r.store.doc('bot/default/cron/m1.json')!.rev
    r.mac.engine.ran('m1', r.now())
    const before = r.store.head()
    await r.mac.pass()
    expect(r.store.head()).toBe(before + 1)
    expect(r.store.doc('bot/default/cron/m1.json')!.rev).toBe(jobDoc)
    expect(JSON.parse(r.store.doc('bot/default/cronlast-mac.json')!.content.toString('utf8'))).toEqual({ by: 'mac', runs: { m1: r.now() } })
  })

  it('an edit on either machine travels per job; the owner pause wins and is told apart from the sync pause', async () => {
    const r = rig()
    r.mac.engine.write([job('m1'), job('m2', { name: 'Esti' })])
    await r.mac.pass()
    await r.vps.pass()
    const vid = r.vps.engine.read().find((j) => j.name === 'Esti')!.id
    // The owner pauses "Evening" from the VPS's screen: the sync keeps it as the owner's, the engine is not asked.
    expect(r.vps.cron.ownerPause('default', vid, true)).toBe(true)
    expect(r.vps.cron.elsewhere('default', vid)).toEqual({ paused: true })
    await r.vps.pass()
    await r.mac.pass()
    expect(r.mac.engine.read().find((j) => j.id === 'm2')).toMatchObject({ enabled: false, state: 'paused' })
    expect(r.mac.engine.read().find((j) => j.id === 'm1')).toMatchObject({ enabled: true })
    // A prompt edit on the Mac reaches the VPS as an update of that one job.
    r.mac.engine.write(r.mac.engine.read().map((j) => (j.id === 'm1' ? { ...j, prompt: 'New text' } : j)))
    await r.mac.pass()
    await r.vps.pass()
    expect(r.vps.engine.read().find((j) => j.name === 'Morning')).toMatchObject({ prompt: 'New text', enabled: false })
    // the Mac's own pause is not the sync's: not "elsewhere"
    expect(r.mac.cron.ownerPause('default', 'm2', false)).toBe(false)
  })

  it('switching to the VPS from a Mac not updated yet: the Mac pauses with a last-run note; the VPS resumes from now, one catch-up run only for a job older than an interval', async () => {
    const r = rig({ mac: 'old' })
    const t = r.now()
    r.mac.engine.write([job('daily', { last_run_at: new Date(t - 2 * HOUR).toISOString() }), job('hourly', { name: 'Hourly', schedule: { kind: 'interval', minutes: 60, display: 'every 60m' }, last_run_at: new Date(t - 3 * HOUR).toISOString() }), job('owner', { name: 'Manual', enabled: false, state: 'paused', paused_at: 'y' })])
    await r.mac.pass()
    await r.vps.pass()
    r.select(VPS, 2)
    // The VPS sees itself selected before the Mac gave up: it waits for the note.
    await r.vps.pass()
    expect(r.vps.engine.calls.filter((c) => c.startsWith('resume'))).toEqual([])
    await r.mac.pass()
    expect(r.mac.engine.read().map((j) => j.state)).toEqual(['paused', 'paused', 'paused'])
    expect(readCronState(r.mac.syncDir).runNote.default).toMatchObject({ epoch: 2, by: MAC })
    await r.vps.pass()
    const byName = (n: string) => r.vps.engine.read().find((j) => j.name === n)!
    expect(byName('Morning')).toMatchObject({ enabled: true, next_run_at: r.now() })
    expect(byName('Hourly')).toMatchObject({ enabled: true })
    expect(byName('Manual')).toMatchObject({ enabled: false })
    // daily: ran 2 h ago (< 1 day): no catch-up; hourly: 3 h ago (> 1 h): once
    expect(r.vps.engine.calls.filter((c) => c.startsWith('trigger'))).toEqual([`trigger ${byName('Hourly').id}`])
    // the Mac's screens show its held jobs as the owner left them
    expect(r.mac.cron.elsewhere('default', 'daily')).toEqual({ paused: false })
    expect(r.mac.cron.elsewhere('default', 'owner')).toEqual({ paused: true })
  })

  it('the old machine never answers: the new one takes over after the wait, without the note', async () => {
    const r = rig({ mac: 'old' })
    r.mac.engine.write([job('m1')])
    await r.mac.pass()
    await r.vps.pass()
    r.select(VPS, 2)
    await r.vps.pass()
    expect(r.vps.engine.read()[0].enabled).toBe(false)
    r.tick(HANDOVER_WAIT_MS + 1000)
    await r.vps.pass()
    expect(r.vps.engine.read()[0].enabled).toBe(true)
  })

  it('a job deleted on one machine goes on the other', async () => {
    const r = rig()
    r.mac.engine.write([job('m1')])
    await r.mac.pass()
    await r.vps.pass()
    expect(r.vps.engine.read()).toHaveLength(1)
    r.mac.engine.write([])
    await r.mac.pass()
    await r.vps.pass()
    expect(r.vps.engine.read()).toEqual([])
  })

  it('an imported job stays paused on both machines, whichever is selected', async () => {
    const r = rig()
    r.mac.engine.write([job('m1', { enabled: false, state: 'paused', paused_at: 'x' })])
    for (const [to, epoch] of [[VPS, 1], [MAC, 2]] as const) {
      await r.mac.pass()
      await r.vps.pass()
      r.select(to, epoch)
      for (const m of [r.mac, r.vps, r.mac, r.vps]) await m.pass()
      r.tick(HANDOVER_WAIT_MS + 1)
      for (const m of [r.mac, r.vps]) await m.pass()
      for (const m of [r.mac, r.vps]) expect(m.engine.read()).toMatchObject([{ enabled: false, state: 'paused' }])
    }
    for (const m of [r.mac, r.vps]) expect(m.engine.calls.filter((c) => /^(resume|trigger)/.test(c))).toEqual([])
  })

  it('a job that this machine cannot hold (its folder is not here) holds up nothing and is not taken for deleted', async () => {
    const r = rig()
    r.vps.engine.missing.add('/Users/anna/shop')
    r.mac.engine.write([job('m1', { workdir: '/Users/anna/shop', enabled: false, state: 'paused', paused_at: 'x' }), job('m2', { name: 'Evening' })])
    fs.writeFileSync(join(r.mac.home, 'SOUL.md'), 'I help Anna.')
    await r.mac.pass()
    for (let i = 0; i < 3; i++) for (const m of [r.vps, r.mac]) await m.pass()
    expect(r.vps.engine.read().map((j) => j.name)).toEqual(['Evening'])
    expect(fs.readFileSync(join(r.vps.home, 'SOUL.md'), 'utf8')).toBe('I help Anna.')
    expect(r.mac.engine.read().map((j) => j.id)).toEqual(['m1', 'm2'])
    // It comes once it can be held, and goes when it is deleted.
    r.mac.engine.write(r.mac.engine.read().map((j) => (j.id === 'm1' ? { ...j, workdir: null } : j)))
    for (const m of [r.mac, r.vps, r.mac]) await m.pass()
    expect(r.vps.engine.read().map((j) => j.name)).toEqual(['Evening', 'Morning'])
    r.mac.engine.write(r.mac.engine.read().filter((j) => j.id !== 'm1'))
    for (const m of [r.mac, r.vps, r.mac]) await m.pass()
    expect(r.vps.engine.read().map((j) => j.name)).toEqual(['Evening'])
  })

  it('an edit that this machine refuses is not undone on the other; a pause in it still holds', async () => {
    const r = rig()
    r.vps.engine.missing.add('/Users/anna/shop')
    r.mac.engine.write([job('m1')])
    await r.mac.pass()
    await r.vps.pass()
    moveByHand(r.mac, 'm1', 'vps')
    for (const m of [r.mac, r.vps]) await m.pass()
    expect(r.vps.engine.read()[0].enabled).toBe(true)
    const edit = (over: Partial<Job>) => r.mac.engine.write(r.mac.engine.read().map((j) => ({ ...j, ...over })))
    edit({ prompt: 'New text', workdir: '/Users/anna/shop' })
    r.mac.cron.ownerPause('default', 'm1', true)
    for (let i = 0; i < 2; i++) for (const m of [r.mac, r.vps]) await m.pass()
    expect(r.mac.engine.read()[0]).toMatchObject({ prompt: 'New text', workdir: '/Users/anna/shop' })
    expect(r.vps.engine.read()[0]).toMatchObject({ prompt: 'Sum it up', enabled: false })
    // What the owner changes on the refusing machine counts again.
    r.vps.engine.write(r.vps.engine.read().map((j) => ({ ...j, prompt: 'Here' })))
    for (const m of [r.vps, r.mac]) await m.pass()
    expect(r.mac.engine.read()[0].prompt).toBe('Here')
  })

  it('a refused job is tried again at the start and every hour, and told once (its home is here)', async () => {
    const r = rig()
    r.vps.engine.missing.add('/srv/shop')
    r.mac.engine.write([job('m1')])
    const both = async () => {
      for (const m of [r.mac, r.vps]) await m.pass()
    }
    await both()
    moveByHand(r.mac, 'm1', 'vps')
    for (let i = 0; i < 2; i++) await both()
    expect(r.running('Morning')).toEqual(['vps'])
    // An edit on the Mac that the VPS, the job's home, cannot hold.
    r.mac.engine.write(r.mac.engine.read().map((j) => ({ ...j, workdir: '/srv/shop' })))
    for (let i = 0; i < 3; i++) await both()
    expect(r.vps.told).toEqual(['refused default/m1 Morning'])
    const tries = () => r.vps.engine.tries.length
    const before = tries()
    await both()
    expect(tries()).toBe(before)
    r.tick(HOUR + 1)
    await both()
    expect(tries()).toBe(before + 1)
    expect(r.vps.told).toHaveLength(1)
    // An engine that does not answer yet is asked again at the next pass, not an hour later.
    r.vps.restart()
    const { update } = r.vps.engine.api
    r.vps.engine.api.update = async () => {
      throw new Error('away')
    }
    await expect(r.vps.cron.retry(['default'])).rejects.toThrow('away')
    r.vps.engine.api.update = update
    await both()
    expect(tries()).toBe(before + 2)
    // The folder is there now: at the next start it is taken, as it is on the Mac and without another change.
    r.vps.engine.missing.clear()
    r.vps.restart()
    const head = r.store.head()
    for (let i = 0; i < 2; i++) await both()
    expect(r.vps.engine.read()).toMatchObject([{ name: 'Morning', workdir: '/srv/shop', enabled: true }])
    expect(r.store.head()).toBe(head)
    expect(r.vps.told).toEqual(['refused default/m1 Morning', 'settled default/m1'])
  })

  it('a refused job that is deleted or changed here is not told about any more', async () => {
    const r = rig()
    r.vps.engine.missing.add('/srv/shop')
    r.mac.engine.write([job('m1'), job('m2')])
    for (const m of [r.mac, r.vps]) await m.pass()
    moveByHand(r.mac, 'm1', 'vps')
    moveByHand(r.mac, 'm2', 'vps')
    for (const m of [r.mac, r.vps, r.mac]) await m.pass()
    r.mac.engine.write(r.mac.engine.read().map((j) => (j.id === 'm1' ? { ...j, workdir: '/srv/shop' } : j)))
    for (const m of [r.mac, r.vps, r.mac]) await m.pass()
    r.mac.engine.write(r.mac.engine.read().flatMap((j) => (j.id === 'm1' ? [] : [{ ...j, workdir: '/srv/shop' }])))
    for (const m of [r.mac, r.vps]) await m.pass()
    expect([...r.vps.told].sort()).toEqual(['refused default/m1 Morning', 'refused default/m2 Morning', 'settled default/m1'])
    r.vps.engine.write(r.vps.engine.read().map((j) => ({ ...j, prompt: 'Here' })))
    for (const m of [r.vps, r.mac]) await m.pass()
    r.tick(HOUR + 1)
    await r.vps.pass()
    expect(r.vps.told.at(-1)).toBe('settled default/m2')
    expect(r.vps.engine.read()[0]).toMatchObject({ prompt: 'Here' })
  })

  it('a pause on the machine that refused an edit goes over with the edit, not with the old job', async () => {
    const r = rig()
    r.vps.engine.missing.add('/Users/anna/shop')
    r.mac.engine.write([job('m1')])
    await r.mac.pass()
    await r.vps.pass()
    moveByHand(r.mac, 'm1', 'vps')
    for (const m of [r.mac, r.vps]) await m.pass()
    r.mac.engine.write(r.mac.engine.read().map((j) => ({ ...j, prompt: 'New text', workdir: '/Users/anna/shop' })))
    for (const m of [r.mac, r.vps, r.mac, r.vps]) await m.pass()
    for (const paused of [true, false, true]) {
      const { id } = r.vps.engine.read()[0]
      await (paused ? r.vps.engine.api.pause('default', id) : r.vps.engine.api.resume('default', id))
      for (const m of [r.vps, r.mac, r.vps, r.mac]) await m.pass()
      expect(r.mac.engine.read()[0]).toMatchObject({ prompt: 'New text', workdir: '/Users/anna/shop' })
      expect(r.mac.cron.elsewhere('default', 'm1')).toEqual({ paused })
      expect(r.vps.engine.read()[0]).toMatchObject({ prompt: 'Sum it up', enabled: !paused })
    }
  })

  it.each(['made', 'changed'])('a job that was refused and is %s now, but could not be resumed yet, is not paused by the owner', async (how) => {
    const r = rig()
    r.mac.engine.write([job('m1', how === 'made' ? { workdir: '/srv/shop', pinned: true } : { enabled: false, state: 'paused' })])
    r.vps.engine.missing.add('/srv/shop')
    moveByHand(r.mac, 'm1', 'vps')
    const both = async () => {
      for (const m of [r.mac, r.vps]) await m.pass()
    }
    for (let i = 0; i < 2; i++) await both()
    if (how === 'changed') {
      r.mac.engine.write(r.mac.engine.read().map((j) => ({ ...j, workdir: '/srv/shop' })))
      r.mac.cron.ownerPause('default', 'm1', false)
      await both()
    }
    r.vps.engine.missing.clear()
    r.vps.restart()
    const { resume } = r.vps.engine.api
    r.vps.engine.api.resume = async () => {
      throw new Error('away')
    }
    // Made (task 8): the move to the VPS, which could not hold it, sent it back to the Mac. With the folder there now
    // the owner moves it again from the VPS: it is made held, and the gate resumes it after the Mac's note.
    if (how === 'made') {
      expect(r.vps.cron.homeOf('default', 'm1')).toBe('mac')
      await r.vps.cron.move('default', 'm1', 'vps')
      await r.vps.configPass()
      await r.mac.pass()
      await r.vps.configPass()
      // The resume fails for this job: the gate goes on (N-R11), the job stays held for the next pass.
      await expect(r.vps.cron.gate(['default'])).resolves.toBe(false)
    } else await expect(r.vps.cron.retry(['default'])).rejects.toThrow('away')
    expect(r.vps.engine.read()).toMatchObject([{ workdir: '/srv/shop', enabled: false }])
    const [doc] = r.vps.cron.virtualDocs('default')!
    expect(JSON.parse(doc.content.toString())).toMatchObject({ paused: false, workdir: '/srv/shop' })
    r.vps.engine.api.resume = resume
    for (let i = 0; i < 2; i++) await both()
    expect(r.vps.engine.read()).toMatchObject([{ workdir: '/srv/shop', enabled: true }])
    expect(r.mac.cron.elsewhere('default', 'm1')).toEqual({ paused: false })
    expect(r.vps.told).toEqual(how === 'made' ? ['moveFailed default/m1 Morning'] : ['refused default/m1 Morning', 'settled default/m1'])
  })

  it.each([true, false])('a job that is made but not completed is not made twice, and does not run by half (selected: %s)', async (self) => {
    const home = tmp()
    const engine = fakeEngine(home, 'v', Date.now)
    let fault: Error | null = new Error('away')
    let isStuck = true
    const api: CronApi = {
      ...engine.api,
      update: async (p, id, u) => {
        if (fault) throw fault
        return engine.api.update(p, id, u)
      },
      remove: async (p, id) => {
        if (isStuck) throw new Error('away')
        return engine.api.remove(p, id)
      }
    }
    const syncDir = tmp()
    const make = () => cronSync({ syncDir, self: VPS, selfName: 'vps', home: () => home, api, selected: () => ({ self, epoch: 1 }), log: () => undefined })
    const def = Buffer.from(JSON.stringify(jobDef(job('m1', { pinned: true }), false)))
    const come = () => make().writeVirtual('default', 'cron/m1.json', def)
    await expect(come()).rejects.toThrow('away')
    fault = new EngineHttpError(400, 'no script')
    await come().catch(() => undefined)
    expect(engine.read()).toMatchObject([{ id: 'v1', enabled: false }])
    expect(make().virtualDocs('default')).toEqual([{ rel: 'cron/m1.json', content: def }])
    await make().gate(['default'])
    expect(engine.read()).toMatchObject([{ id: 'v1', enabled: false }])
    fault = null
    isStuck = false
    await come()
    expect(engine.read()).toMatchObject([{ id: 'v1', pinned: true, enabled: self }])
    if (!self) expect(make().elsewhere('default', 'v1')).toEqual({ paused: false })
  })

  it('a job that the engine fails on (500) waits alone: it does not stop the pass', async () => {
    const home = tmp()
    const engine = fakeEngine(home, 'v', Date.now)
    let broken = true
    const api: CronApi = {
      ...engine.api,
      update: async (p, id, u) => {
        if (broken) throw new EngineHttpError(500, 'Internal Server Error')
        return engine.api.update(p, id, u)
      }
    }
    const cron = cronSync({ syncDir: tmp(), self: VPS, selfName: 'vps', home: () => home, api, selected: () => ({ self: true, epoch: 1 }), log: () => undefined })
    const def = (o: Partial<Job>) => Buffer.from(JSON.stringify(jobDef(job('x', o), false)))
    await cron.writeVirtual('default', 'cron/m1.json', def({ prompt: 'one' }))
    await expect(cron.writeVirtual('default', 'cron/m1.json', def({ prompt: 'two' }))).resolves.toBeUndefined()
    expect(engine.read()).toMatchObject([{ prompt: 'one' }])
    broken = false
    await cron.retry(['default'])
    expect(engine.read()).toMatchObject([{ prompt: 'two' }])
  })

  it('a renamed bot keeps its jobs: which is which, the pause of the sync, what was refused', async () => {
    const home = tmp()
    const bot = (name: string) => join(home, 'profiles', name)
    fs.mkdirSync(bot('kuto'), { recursive: true })
    const engine = fakeEngine(bot('kuto'), 'v', Date.now)
    engine.missing.add('/Users/anna/shop')
    const cron = cronSync({ syncDir: tmp(), self: VPS, selfName: 'vps', home: () => home, api: engine.api, selected: () => ({ self: false, epoch: 1 }), log: () => undefined })
    const def = (o: Partial<Job>) => Buffer.from(JSON.stringify(jobDef(job('x', o), false)))
    await cron.writeVirtual('kuto', 'cron/m1.json', def({}))
    await cron.writeVirtual('kuto', 'cron/m2.json', def({ workdir: '/Users/anna/shop' }))
    const before = cron.virtualDocs('kuto')
    expect(before?.map((d) => d.rel)).toEqual(['cron/m1.json', 'cron/m2.json'])
    fs.renameSync(bot('kuto'), bot('kutato'))
    cron.renamed('kuto', 'kutato')
    expect(cron.virtualDocs('kutato')).toEqual(before)
    expect(cron.elsewhere('kutato', 'v1')).toEqual({ paused: false })
  })

  it('helpers: the schedule text, the interval, the canonical definition', () => {
    expect(scheduleText({ kind: 'cron', expr: '0 9 * * 1' })).toBe('0 9 * * 1')
    expect(scheduleText({ kind: 'interval', minutes: 30 })).toBe('every 30m')
    expect(scheduleText({ kind: 'once', run_at: '2026-12-24T18:00:00' })).toBe('2026-12-24T18:00:00')
    expect(intervalMs('every 30m')).toBe(30 * 60_000)
    expect(intervalMs('0 9 * * *', new Date(2026, 11, 12, 12))).toBe(24 * HOUR)
    expect(intervalMs('2026-12-24T18:00:00')).toBeNull()
    expect(Object.keys(jobDef(job('a', { zzz: 1, last_run_at: 'x' }), false))).toEqual(['deliver', 'name', 'paused', 'prompt', 'repeat', 'schedule'])
  })
})

describe("a job's home (spec 2026-12-18): it runs where it was made", () => {
  const both = async (r: Rig, n = 1) => {
    for (let i = 0; i < n; i++) for (const m of [r.mac, r.vps]) await m.pass()
  }

  it('first pass after the update: the machine that ran the jobs writes itself as their home; the other writes none', async () => {
    const r = rig({ mac: 'old', vps: 'old' })
    r.mac.engine.write([job('m1'), job('m2', { name: 'Evening', enabled: false, state: 'paused', paused_at: 'x' })])
    await both(r, 2)
    // The VPS is updated first: it does not run the jobs, so it writes no home.
    r.vps.upgrade()
    await both(r, 2)
    expect(r.doc('m1')).not.toHaveProperty('home')
    expect(r.vps.engine.read().map((j) => j.enabled)).toEqual([false, false])
    // Then the Mac: every doc gets home = mac, the jobs go on as they were.
    r.mac.upgrade()
    await r.mac.pass()
    for (const uid of ['m1', 'm2']) expect(r.doc(uid)).toMatchObject({ home: 'mac', homeEpoch: 0 })
    await both(r, 2)
    expect(r.mac.engine.read().map((j) => j.enabled)).toEqual([true, false])
    expect(r.vps.engine.read().map((j) => j.enabled)).toEqual([false, false])
    const vid = r.vps.engine.read()[0].id
    expect(r.vps.cron.homeOf('default', vid)).toBe('mac')
    expect(r.mac.cron.homeOf('default', 'm1')).toBe('mac')
    // The home never reaches the engine.
    for (const m of [r.mac, r.vps]) for (const j of m.engine.read()) expect(j).not.toHaveProperty('home')
    expect(r.mac.told).toEqual([])
    expect(r.vps.told).toEqual([])
  })

  it('a job made here gets this machine as its home, also on the machine that is not selected', async () => {
    const r = rig()
    r.mac.engine.write([job('m1')])
    await both(r)
    // A bot on the VPS makes a job in a chat.
    r.vps.engine.write([...r.vps.engine.read(), job('v9', { name: 'Report' })])
    await both(r, 2)
    expect(r.doc('v9')).toMatchObject({ home: 'vps', homeEpoch: 0 })
    expect(r.doc('m1')).toMatchObject({ home: 'mac' })
    expect(r.running('Report')).toEqual(['vps'])
    expect(r.running('Morning')).toEqual(['mac'])
    const mid = r.mac.engine.read().find((j) => j.name === 'Report')!.id
    expect(r.mac.cron.homeOf('default', mid)).toBe('vps')
    expect(r.mac.cron.elsewhere('default', mid)).toEqual({ paused: false })
  })

  it('the gate runs the jobs whose home is here and holds the others, whatever is selected; the owner pause holds', async () => {
    const r = rig()
    r.mac.engine.write([job('m1'), job('m2', { name: 'Evening', enabled: false, state: 'paused', paused_at: 'x' })])
    await both(r)
    r.vps.engine.write([...r.vps.engine.read(), job('v9', { name: 'Report' })])
    await both(r, 2)
    const check = () => {
      expect(r.running('Morning')).toEqual(['mac'])
      expect(r.running('Evening')).toEqual([])
      expect(r.running('Report')).toEqual(['vps'])
    }
    check()
    const onVps = (n: string) => r.vps.engine.read().find((j) => j.name === n)!.id
    expect(r.vps.cron.elsewhere('default', onVps('Evening'))).toEqual({ paused: true })
    // The switcher picks the view only: nothing moves, also after the wait.
    for (const [to, epoch] of [[VPS, 2], [MAC, 3]] as const) {
      r.select(to, epoch)
      await both(r, 2)
      r.tick(HANDOVER_WAIT_MS + 1)
      await both(r, 2)
      check()
    }
    // The owner resumes "Evening" from the VPS's screen: it runs at its home, the Mac.
    r.vps.cron.ownerPause('default', onVps('Evening'), false)
    await both(r, 2)
    expect(r.running('Evening')).toEqual(['mac'])
    expect(r.vps.engine.calls.filter((c) => /^(resume|trigger)/.test(c))).toEqual([])
  })

  it('a job taken to the other machine is handed over: paused at the old home with a note, resumed at the new one', async () => {
    const r = rig()
    const t = r.now()
    r.mac.engine.write([job('hourly', { name: 'Hourly', schedule: { kind: 'interval', minutes: 60, display: 'every 60m' }, last_run_at: new Date(t - 3 * HOUR).toISOString() }), job('m2', { name: 'Stays' })])
    await both(r, 2)
    moveByHand(r.mac, 'hourly', 'vps')
    // The VPS hears of it before the Mac gave it up: it waits.
    await r.mac.pass()
    expect(r.running('Hourly')).toEqual([])
    expect(readCronState(r.mac.syncDir).runNote.default).toMatchObject({ by: MAC, gave: { hourly: 1 } })
    await r.vps.pass()
    expect(r.running('Hourly')).toEqual(['vps'])
    expect(r.running('Stays')).toEqual(['mac'])
    const vid = r.vps.engine.read().find((j) => j.name === 'Hourly')!.id
    expect(r.vps.engine.calls).toContain(`trigger ${vid}`)
    expect(r.doc('hourly')).toMatchObject({ home: 'vps', homeEpoch: 1 })
    // And another one back: both machines have given a job up, the note does not go back and forth after that.
    moveByHand(r.vps, 'm2', 'vps')
    r.tick(HANDOVER_WAIT_MS + 1)
    await both(r, 3)
    expect(r.running('Stays')).toEqual(['vps'])
    moveByHand(r.vps, 'hourly', 'mac')
    await both(r, 3)
    expect(r.running('Hourly')).toEqual(['mac'])
    const head = r.store.head()
    for (let i = 0; i < 10; i++) {
      r.tick(30_000)
      await both(r)
    }
    expect(r.store.head()).toBe(head)
  })

  it('mixed versions: a job without a home keeps running where it ran until a home is written, never on both', async () => {
    const r = rig({ mac: 'old', vps: 'old' })
    r.mac.engine.write([job('m1')])
    await both(r, 2)
    r.vps.upgrade()
    const never = () => {
      for (const n of ['Morning', 'Report', 'Late']) expect(r.running(n).length).toBeLessThanOrEqual(1)
    }
    // The old Mac runs it; the updated VPS holds it paused (old rule), and its own new job runs there only.
    r.vps.engine.write([...r.vps.engine.read(), job('v9', { name: 'Report' })])
    for (let i = 0; i < 3; i++) {
      await both(r)
      never()
    }
    expect(r.running('Morning')).toEqual(['mac'])
    expect(r.running('Report')).toEqual(['vps'])
    expect(r.doc('m1')).not.toHaveProperty('home')
    // A job the old Mac makes has no home either: the old rule, the Mac runs it.
    r.mac.engine.write([...r.mac.engine.read(), job('m7', { name: 'Late' })])
    await both(r, 2)
    never()
    expect(r.running('Late')).toEqual(['mac'])
    // The old Mac switches to the VPS: it gives everything up with its note; the VPS takes the homeless jobs, once.
    r.select(VPS, 2)
    for (let i = 0; i < 3; i++) {
      await both(r)
      never()
    }
    expect(r.running('Morning')).toEqual(['vps'])
    expect(r.running('Late')).toEqual(['vps'])
    expect(r.doc('m1')).toMatchObject({ home: 'vps' })
    // A Mac not updated yet cannot hold a doc with a home (its engine refuses the field): it tells the owner once per job.
    expect([...r.mac.told].sort()).toEqual(['refused default/m1 Morning', 'refused default/m7 Late', 'refused default/v9 Report'])
    // The Mac is updated: the homes hold, the job made on the VPS comes to the Mac held paused.
    r.mac.upgrade()
    r.tick(HOUR + 1)
    for (let i = 0; i < 3; i++) {
      await both(r)
      never()
    }
    expect(r.running('Morning')).toEqual(['vps'])
    expect(r.running('Report')).toEqual(['vps'])
    expect(r.mac.engine.read().map((j) => j.name).sort()).toEqual(['Late', 'Morning', 'Report'])
    // Once updated, it takes them all: each item is settled.
    expect(r.mac.told.filter((t) => t.startsWith('settled')).sort()).toEqual(['settled default/m1', 'settled default/m7', 'settled default/v9'])
    expect(r.vps.told).toEqual([])
  })

  it('a job made on the machine that is not selected goes out with its home at once: the other machine pulling before its gate does not run it', async () => {
    const r = rig()
    r.mac.engine.write([job('m1')])
    await both(r, 2)
    r.vps.engine.write([...r.vps.engine.read(), job('v9', { name: 'Report' })])
    // The VPS's config pass pushes the new job; its gate comes only after the Mac has pulled it.
    await r.vps.configPass()
    expect(r.doc('v9')).toMatchObject({ home: 'vps', homeEpoch: 0 })
    await r.mac.pass()
    expect(r.running('Report')).toEqual(['vps'])
    await r.vps.cron.gate(['default'])
    await r.vps.configPass()
    for (let i = 0; i < 3; i++) {
      await both(r)
      expect(r.running('Report')).toEqual(['vps'])
    }
    expect(r.doc('v9')).toMatchObject({ home: 'vps', homeEpoch: 0 })
    const mid = r.mac.engine.read().find((j) => j.name === 'Report')!.id
    expect(r.mac.cron.homeOf('default', mid)).toBe('vps')
  })

  it('a job the selected machine cannot hold (its folder is not there) gets its home on the machine that holds it', async () => {
    const r = rig({ mac: 'old', vps: 'old' })
    r.vps.engine.missing.add('/Users/anna/shop')
    r.select(VPS, 1)
    // Made on the Mac before the update while the VPS was selected: the Mac holds it for the VPS, which refuses it.
    r.mac.engine.write([job('m1', { workdir: '/Users/anna/shop' })])
    await both(r, 2)
    expect(r.vps.engine.read()).toEqual([])
    expect(r.running('Morning')).toEqual([])
    r.mac.upgrade()
    r.vps.upgrade()
    await both(r, 2)
    expect(r.doc('m1')).toMatchObject({ home: 'mac', homeEpoch: 0 })
    r.tick(HANDOVER_WAIT_MS + 1)
    await both(r, 2)
    expect(r.running('Morning')).toEqual(['mac'])
    expect(r.mac.cron.homeOf('default', 'm1')).toBe('mac')
    expect(r.vps.cron.homeOf('default', 'm1')).toBe('mac')
    // The VPS still cannot hold it: nothing of it runs there. Its home is the Mac now, so the item is settled: it need not
    // run on the VPS.
    expect(r.vps.engine.read()).toEqual([])
    r.tick(HOUR + 1)
    await both(r, 2)
    expect(r.vps.told).toEqual(['refused default/m1 Morning', 'settled default/m1'])
  })

  it('a job whose home is the other machine raises no item when this machine cannot hold it: it need not run here', async () => {
    const r = rig()
    r.vps.engine.missing.add('/srv/shop')
    r.mac.engine.write([job('m1', { workdir: '/srv/shop' })])
    await both(r, 3)
    expect(r.vps.engine.read()).toEqual([])
    r.tick(HOUR + 1)
    await both(r, 2)
    expect(r.vps.told).toEqual([])
    expect(r.running('Morning')).toEqual(['mac'])
  })

  it('made on the VPS while the Mac was away: home stays the VPS, the Mac holds it paused after its pass', async () => {
    const r = rig()
    r.mac.engine.write([job('m1')])
    await both(r, 2)
    r.vps.engine.write([...r.vps.engine.read(), job('v9', { name: 'Report' })])
    for (let i = 0; i < 3; i++) await r.vps.pass()
    r.tick(HANDOVER_WAIT_MS + 1)
    await r.vps.pass()
    expect(r.running('Report')).toEqual(['vps'])
    await r.mac.pass()
    const mid = r.mac.engine.read().find((j) => j.name === 'Report')!.id
    expect(r.mac.engine.read().find((j) => j.id === mid)).toMatchObject({ enabled: false })
    expect(r.mac.cron.homeOf('default', mid)).toBe('vps')
    r.tick(HANDOVER_WAIT_MS + 1)
    await both(r, 2)
    expect(r.running('Report')).toEqual(['vps'])
    expect(r.doc('v9')).toMatchObject({ home: 'vps' })
  })
})

describe('a version skew with the other machine (it pauses its own gate): the selection decides nothing', () => {
  it('jobs without a home stay where they run: no home given, none resumed or paused by a switch; after the update they keep running there, never on both', async () => {
    // The Mac was selected: the Mac runs the job, the VPS holds it.
    const r = rig({ mac: 'old', vps: 'old' })
    r.mac.engine.write([job('m1')])
    for (let i = 0; i < 2; i++) for (const m of [r.mac, r.vps]) await m.pass()
    r.vps.upgrade()
    // The Mac's hello is skewed from now on: it does not pass any more, it keeps running what it ran.
    r.freeze('vps', true)
    r.vps.engine.write([...r.vps.engine.read(), job('v9', { name: 'Report' })])
    // The owner switches to the VPS (its web screens or the phone).
    r.select(VPS, 2)
    for (let i = 0; i < 3; i++) await r.vps.pass()
    r.tick(HANDOVER_WAIT_MS + 1)
    for (let i = 0; i < 2; i++) await r.vps.pass()
    expect(r.running('Morning')).toEqual(['mac'])
    expect(r.doc('m1')).not.toHaveProperty('home')
    expect(r.vps.engine.calls.filter((c) => /^(resume|trigger)/.test(c))).toEqual([])
    // A job made on the VPS still gets the VPS as its home and runs there.
    expect(r.running('Report')).toEqual(['vps'])
    // The Mac is updated: the job stays where it ran (decision 1), whichever machine passes first; never on both.
    r.mac.upgrade()
    r.freeze('vps', false)
    for (let i = 0; i < 4; i++) {
      for (const m of i % 2 ? [r.vps, r.mac] : [r.mac, r.vps]) await m.pass()
      expect(r.running('Morning').length).toBeLessThanOrEqual(1)
      r.tick(HANDOVER_WAIT_MS + 1)
    }
    expect(r.running('Morning')).toEqual(['mac'])
    expect(r.doc('m1')).toMatchObject({ home: 'mac' })
    expect(r.running('Report')).toEqual(['vps'])
  })

  it('the VPS ran the jobs: a switch to the Mac during the skew does not pause them there (the Mac would not resume them)', async () => {
    const r = rig({ mac: 'old', vps: 'old' })
    r.mac.engine.write([job('m1')])
    r.select(VPS, 1)
    for (let i = 0; i < 2; i++) for (const m of [r.mac, r.vps]) await m.pass()
    r.tick(HANDOVER_WAIT_MS + 1)
    for (let i = 0; i < 2; i++) for (const m of [r.mac, r.vps]) await m.pass()
    expect(r.running('Morning')).toEqual(['vps'])
    r.vps.upgrade()
    r.freeze('vps', true)
    r.select(MAC, 2)
    for (let i = 0; i < 3; i++) await r.vps.pass()
    expect(r.running('Morning')).toEqual(['vps'])
    expect(r.doc('m1')).not.toHaveProperty('home')
  })
})

describe('the Mac updated first, the VPS still on the old protocol (0.1.3): the old rule until both are updated', () => {
  /** Both on this release with homes (a Mac job and a VPS job), then the VPS on 0.1.3 again: the trial's scenario 10. */
  const homesThenOldVps = async (selectVps: boolean) => {
    const r = rig()
    if (selectVps) r.select(VPS, 1)
    r.mac.engine.write([job('m1', { name: 'Mac job' })])
    r.vps.engine.write([job('v1', { name: 'VPS job' })])
    for (let i = 0; i < 3; i++) {
      for (const m of [r.mac, r.vps]) await m.pass()
      r.tick(HANDOVER_WAIT_MS + 1)
    }
    expect(r.running('Mac job')).toEqual(['mac'])
    expect(r.running('VPS job')).toEqual(['vps'])
    r.vps.downgrade()
    r.olderPeer('mac', true)
    return r
  }
  const window = async (r: Rig, check: () => void) => {
    for (let i = 0; i < 4; i++) {
      for (const m of i % 2 ? [r.vps, r.mac] : [r.mac, r.vps]) await (m === r.mac ? m.gateOnly() : m.pass())
      check()
      r.tick(HANDOVER_WAIT_MS + 1)
    }
  }

  it('the Mac selected: the old VPS pauses every job, so the Mac runs all of them, the VPS-made one too (no silent stop)', async () => {
    const r = await homesThenOldVps(false)
    await window(r, () => {
      for (const n of ['Mac job', 'VPS job']) expect(r.running(n).length).toBeLessThanOrEqual(1)
    })
    expect(r.running('Mac job')).toEqual(['mac'])
    expect(r.running('VPS job')).toEqual(['mac'])
  })

  it('the VPS selected: the old VPS runs every job, so the Mac runs none, its own one neither (no double run)', async () => {
    const r = await homesThenOldVps(true)
    await window(r, () => {
      for (const n of ['Mac job', 'VPS job']) expect(r.running(n).length).toBeLessThanOrEqual(1)
    })
    expect(r.running('Mac job')).toEqual(['vps'])
    expect(r.running('VPS job')).toEqual(['vps'])
  })

  it('a job made on the Mac in the window, which the old VPS never got, runs on the Mac (not nowhere); after the update its home is the Mac, never on both', async () => {
    const r = rig({ mac: 'old', vps: 'old' })
    r.mac.engine.write([job('m1')])
    r.select(VPS, 1)
    for (let i = 0; i < 2; i++) {
      for (const m of [r.mac, r.vps]) await m.pass()
      r.tick(HANDOVER_WAIT_MS + 1)
    }
    r.mac.upgrade()
    r.olderPeer('mac', true)
    // A bot in a Mac chat makes a job while the VPS is selected and still old.
    r.mac.engine.write([...r.mac.engine.read(), job('m2', { name: 'New one' })])
    for (let i = 0; i < 3; i++) {
      await r.mac.gateOnly()
      await r.vps.pass()
      r.tick(HANDOVER_WAIT_MS + 1)
    }
    expect(r.running('New one')).toEqual(['mac'])
    expect(r.running('Morning')).toEqual(['vps'])
    r.vps.upgrade()
    r.olderPeer('mac', false)
    for (let i = 0; i < 4; i++) {
      for (const m of i % 2 ? [r.vps, r.mac] : [r.mac, r.vps]) await m.pass()
      expect(r.running('New one').length).toBeLessThanOrEqual(1)
      expect(r.running('Morning').length).toBeLessThanOrEqual(1)
      r.tick(HANDOVER_WAIT_MS + 1)
    }
    expect(r.running('New one')).toEqual(['mac'])
    expect(r.doc('m2')).toMatchObject({ home: 'mac' })
    expect(r.running('Morning')).toEqual(['vps'])
    // B6: the two machines' first homes at once are not the owner's conflict.
    expect(r.store.conflictsSince(0).filter((c) => c.path.includes('/cron/'))).toEqual([])
  })

  it('B6: a VPS-made job the Mac ran in the window: after the update both give it a home at once, the Mac wins, and nobody sees a conflict', async () => {
    const r = rig({ mac: 'old', vps: 'old' })
    r.vps.engine.write([job('v1', { name: 'Bot job' })])
    for (let i = 0; i < 2; i++) {
      for (const m of [r.vps, r.mac]) await m.pass()
      r.tick(HANDOVER_WAIT_MS + 1)
    }
    r.mac.upgrade()
    r.olderPeer('mac', true)
    await r.mac.gateOnly()
    // As in the trial: the 0.1.3 VPS brain could not pause it (B1), so the VPS ran its own job too.
    const vst = join(r.vps.syncDir, 'cron-state.json')
    fs.writeFileSync(vst, JSON.stringify({ ...JSON.parse(fs.readFileSync(vst, 'utf8')), syncPaused: {}, owner: {} }))
    r.vps.engine.write(r.vps.engine.read().map((j) => ({ ...j, enabled: true, state: 'scheduled', paused_at: null })))
    r.vps.upgrade()
    r.olderPeer('mac', false)
    // Both gates run before either has seen the other's doc: each gives the job a home at epoch 0.
    await r.mac.gateOnly()
    await r.vps.gateOnly()
    for (let i = 0; i < 4; i++) {
      for (const m of [r.vps, r.mac]) await m.pass()
      if (i) expect(r.running('Bot job').length).toBeLessThanOrEqual(1)
      r.tick(HANDOVER_WAIT_MS + 1)
    }
    expect(r.running('Bot job')).toEqual(['mac'])
    expect(r.store.conflictsSince(0).filter((c) => c.path.includes('/cron/'))).toEqual([])
  })

  it('leaving the window with homes (the Mac was selected): the VPS job goes back to the VPS, the Mac job stays, never on both', async () => {
    const r = await homesThenOldVps(false)
    await window(r, () => undefined)
    expect(r.running('VPS job')).toEqual(['mac'])
    r.vps.upgrade()
    r.olderPeer('mac', false)
    for (let i = 0; i < 5; i++) {
      for (const m of i % 2 ? [r.vps, r.mac] : [r.mac, r.vps]) await m.pass()
      for (const n of ['Mac job', 'VPS job']) expect(r.running(n).length, n).toBeLessThanOrEqual(1)
      r.tick(HANDOVER_WAIT_MS + 1)
    }
    expect(r.running('Mac job')).toEqual(['mac'])
    expect(r.running('VPS job')).toEqual(['vps'])
  })

  it('a Move in the window is refused with its reason (the old VPS knows no homes): update the VPS first', async () => {
    const r = await homesThenOldVps(false)
    await expect(r.mac.cron.move('default', 'm1', 'vps')).rejects.toThrow(/cron\.move\.updateVpsFirst/)
  })

  it('from 0.1.3 on both: no home is given in the window; after the VPS update the jobs stay where they ran (decision 1), never on both', async () => {
    const r = rig({ mac: 'old', vps: 'old' })
    r.mac.engine.write([job('m1')])
    r.select(VPS, 1)
    for (let i = 0; i < 2; i++) {
      for (const m of [r.mac, r.vps]) await m.pass()
      r.tick(HANDOVER_WAIT_MS + 1)
    }
    for (const m of [r.mac, r.vps]) await m.pass()
    expect(r.running('Morning')).toEqual(['vps'])
    r.mac.upgrade()
    r.olderPeer('mac', true)
    for (let i = 0; i < 3; i++) {
      await r.mac.gateOnly()
      await r.vps.pass()
      r.tick(HANDOVER_WAIT_MS + 1)
    }
    expect(r.running('Morning')).toEqual(['vps'])
    expect(JSON.parse(fs.readFileSync(join(r.mac.syncDir, 'cron-state.json'), 'utf8')).homes ?? {}).toEqual({})
    // The VPS is updated: both speak this protocol again.
    r.vps.upgrade()
    r.olderPeer('mac', false)
    for (let i = 0; i < 4; i++) {
      for (const m of i % 2 ? [r.vps, r.mac] : [r.mac, r.vps]) await m.pass()
      expect(r.running('Morning').length).toBeLessThanOrEqual(1)
      r.tick(HANDOVER_WAIT_MS + 1)
    }
    expect(r.running('Morning')).toEqual(['vps'])
    expect(r.doc('m1')).toMatchObject({ home: 'vps' })
  })
})

describe('moving a job (spec 2026-12-18 "Moving a job")', () => {
  const both = async (r: Rig, n = 1) => {
    for (let i = 0; i < n; i++) for (const m of [r.mac, r.vps]) await m.pass()
  }
  const idOn = (m: Machine, name: string) => m.engine.read().find((j) => j.name === name)!.id
  const code = async (f: () => Promise<unknown>): Promise<string | null> => {
    try {
      await f()
      return null
    } catch (e) {
      return (e as { errorCode?: string }).errorCode ?? String(e)
    }
  }

  it('move writes the new home one epoch up; the old home pauses with its note; the new one resumes and runs once when the last run is older than one interval', async () => {
    const r = rig()
    const t = r.now()
    r.mac.engine.write([job('hourly', { name: 'Hourly', schedule: { kind: 'interval', minutes: 60, display: 'every 60m' }, last_run_at: new Date(t - 3 * HOUR).toISOString() }), job('m2', { name: 'Stays' })])
    await both(r, 2)
    expect(r.doc('hourly')).toMatchObject({ home: 'mac', homeEpoch: 0 })
    // Moved from the Mac's screen.
    await r.mac.cron.move('default', 'hourly', 'vps')
    expect(r.mac.cron.homeOf('default', 'hourly')).toBe('vps')
    await r.mac.pass()
    expect(r.doc('hourly')).toMatchObject({ home: 'vps', homeEpoch: 1 })
    expect(r.running('Hourly')).toEqual([])
    expect(readCronState(r.mac.syncDir).runNote.default).toMatchObject({ by: MAC, gave: { hourly: 1 } })
    await r.vps.pass()
    expect(r.running('Hourly')).toEqual(['vps'])
    expect(r.running('Stays')).toEqual(['mac'])
    expect(r.vps.engine.calls.filter((c) => c === `trigger ${idOn(r.vps, 'Hourly')}`)).toHaveLength(1)
    // Moved back from the VPS's screen (its own id there): epoch 2, no catch-up (it ran just now on the VPS).
    r.vps.engine.ran(idOn(r.vps, 'Hourly'), r.now())
    await r.vps.cron.move('default', idOn(r.vps, 'Hourly'), 'mac')
    await both(r, 2)
    expect(r.doc('hourly')).toMatchObject({ home: 'mac', homeEpoch: 2 })
    expect(r.running('Hourly')).toEqual(['mac'])
    expect(r.mac.engine.calls).not.toContain('trigger hourly')
    // The home never reaches the engine.
    for (const m of [r.mac, r.vps]) for (const j of m.engine.read()) expect(j).not.toHaveProperty('home')
  })

  it('a last-run note from before the update (no `gave`) does not count for a move: the new home waits for the old one', async () => {
    const r = rig()
    r.mac.engine.write([job('m1')])
    r.select(MAC, 3)
    await both(r, 2)
    // A note the Mac wrote before job homes, kept on the VPS: it says only the selection epoch it gave up at.
    const file = join(r.vps.syncDir, 'cron-state.json')
    const st = JSON.parse(fs.readFileSync(file, 'utf8')) as { remoteNote: Record<string, unknown> }
    st.remoteNote.default = { epoch: 3, by: MAC, runs: {} }
    fs.writeFileSync(file, JSON.stringify(st))
    await r.vps.cron.move('default', idOn(r.vps, 'Morning'), 'vps')
    await r.vps.pass()
    await r.vps.pass()
    expect(r.running('Morning')).toEqual(['mac'])
    await r.mac.pass()
    await r.vps.pass()
    expect(r.running('Morning')).toEqual(['vps'])
  })

  it("the owner's pause survives a move, both ways", async () => {
    const r = rig()
    r.mac.engine.write([job('m1', { enabled: false, state: 'paused', paused_at: 'x' })])
    await both(r, 2)
    await r.mac.cron.move('default', 'm1', 'vps')
    r.tick(HANDOVER_WAIT_MS + 1)
    await both(r, 3)
    expect(r.running('Morning')).toEqual([])
    expect(r.doc('m1')).toMatchObject({ home: 'vps', homeEpoch: 1, paused: true })
    expect(r.mac.cron.elsewhere('default', 'm1')).toEqual({ paused: true })
    expect(r.vps.cron.elsewhere('default', idOn(r.vps, 'Morning'))).toBeNull()
    // Resumed at its new home, moved back: it runs on the Mac, not paused.
    await r.vps.engine.api.resume('default', idOn(r.vps, 'Morning'))
    await both(r, 2)
    await r.vps.cron.move('default', idOn(r.vps, 'Morning'), 'mac')
    await both(r, 3)
    expect(r.running('Morning')).toEqual(['mac'])
    expect(r.doc('m1')).toMatchObject({ home: 'mac', homeEpoch: 2, paused: false })
  })

  it('a job is moving (for the screens) from the move until its new home runs it, on both machines', async () => {
    const r = rig()
    r.mac.engine.write([job('m1')])
    await both(r, 2)
    const vid = idOn(r.vps, 'Morning')
    expect(r.mac.cron.moving('default', 'm1')).toBe(false)
    expect(r.vps.cron.moving('default', vid)).toBe(false)
    // The old home, moved from its screen: still running here until its gate gives it up.
    await r.mac.cron.move('default', 'm1', 'vps')
    expect(r.mac.cron.moving('default', 'm1')).toBe(true)
    await r.mac.pass()
    expect(r.mac.cron.moving('default', 'm1')).toBe(false)
    await r.vps.pass()
    expect(r.vps.cron.moving('default', vid)).toBe(false)
    // The new home, moved from its own screen while the old one is away: held here until the wait ends.
    await r.vps.cron.move('default', vid, 'mac')
    await r.vps.pass()
    await r.vps.cron.move('default', vid, 'vps')
    await r.vps.pass()
    expect(r.vps.engine.read()[0]).toMatchObject({ enabled: false })
    expect(r.vps.cron.moving('default', vid)).toBe(true)
    r.tick(HANDOVER_WAIT_MS + 1)
    await r.vps.pass()
    expect(r.vps.cron.moving('default', vid)).toBe(false)
    // A job without a home (the old rule) never is.
    expect(r.vps.cron.moving('default', 'nope')).toBe(false)
  })

  it('the old home never answers: the new home takes over after the wait', async () => {
    const r = rig()
    r.mac.engine.write([job('m1')])
    await both(r, 2)
    // The VPS's screen moves it there while the Mac is away.
    await r.vps.cron.move('default', idOn(r.vps, 'Morning'), 'vps')
    await r.vps.pass()
    await r.vps.pass()
    expect(r.vps.engine.read()[0]).toMatchObject({ enabled: false })
    r.tick(HANDOVER_WAIT_MS + 1)
    await r.vps.pass()
    expect(r.vps.engine.read()[0]).toMatchObject({ enabled: true })
    // The Mac comes back and gives it up.
    await r.mac.pass()
    expect(r.running('Morning')).toEqual(['vps'])
  })

  it('moving to where the job is is refused with cron.move.same, also for a job without a home', async () => {
    const r = rig({ mac: 'old', vps: 'old' })
    r.mac.engine.write([job('m1')])
    await both(r, 2)
    r.vps.upgrade()
    // No home yet: it runs where the old rule runs it (the Mac).
    const vid = idOn(r.vps, 'Morning')
    expect(r.vps.cron.homeOf('default', vid)).toBeNull()
    expect(await code(() => r.vps.cron.move('default', vid, 'mac'))).toBe('cron.move.same')
    await r.vps.cron.move('default', vid, 'vps')
    expect(r.vps.cron.homeOf('default', vid)).toBe('vps')
    expect(await code(() => r.vps.cron.move('default', vid, 'vps'))).toBe('cron.move.same')
    expect(readCronState(r.vps.syncDir).homes[`default/m1`]).toEqual({ home: 'vps', epoch: 1 })
  })

  it('a doc that says "home is here" for a job this machine never had is made paused and waits for the old home', async () => {
    const r = rig()
    r.mac.engine.write([job('m1')])
    await both(r, 2)
    // Made on the VPS and moved to the Mac at once, before the Mac ever saw it.
    r.vps.engine.write([...r.vps.engine.read(), job('v9', { name: 'Report' })])
    await r.vps.pass()
    await r.vps.cron.move('default', 'v9', 'mac')
    // The VPS pushes the move; its gate comes only after the Mac has pulled it.
    await r.vps.configPass()
    expect(r.doc('v9')).toMatchObject({ home: 'mac', homeEpoch: 1 })
    await r.mac.pass()
    expect(r.running('Report')).toEqual(['vps'])
    await r.vps.cron.gate(['default'])
    await r.vps.configPass()
    await r.mac.pass()
    expect(r.running('Report')).toEqual(['mac'])
  })

  it('equal epoch, different homes: both machines settle on the same one (the lexically smaller name, mac)', async () => {
    const r = rig()
    r.mac.engine.write([job('m1')])
    await both(r, 2)
    // A stale view on the VPS stamped its own home at the same epoch (as during an online switch).
    const file = join(r.vps.syncDir, 'cron-state.json')
    const st = JSON.parse(fs.readFileSync(file, 'utf8')) as { homes: Record<string, { home: string; epoch: number }> }
    st.homes['default/m1'] = { home: 'vps', epoch: 0 }
    fs.writeFileSync(file, JSON.stringify(st))
    for (let i = 0; i < 4; i++) {
      await both(r)
      expect(r.running('Morning').length).toBeLessThanOrEqual(1)
    }
    r.tick(HANDOVER_WAIT_MS + 1)
    await both(r, 3)
    expect(r.mac.cron.homeOf('default', 'm1')).toBe('mac')
    expect(r.vps.cron.homeOf('default', idOn(r.vps, 'Morning'))).toBe('mac')
    expect(r.doc('m1')).toMatchObject({ home: 'mac', homeEpoch: 0 })
    expect(r.running('Morning')).toEqual(['mac'])
  })

  it('passes that overlap on one machine: the gates run one after another, the catch-up runs once', async () => {
    const r = rig()
    const t = r.now()
    r.mac.engine.write([job('hourly', { name: 'Hourly', schedule: { kind: 'interval', minutes: 60, display: 'every 60m' }, last_run_at: new Date(t - 3 * HOUR).toISOString() })])
    await both(r, 2)
    await r.mac.cron.move('default', 'hourly', 'vps')
    await r.mac.pass()
    await r.vps.configPass()
    // The move's pass and the timer's pass at once.
    await Promise.all([r.vps.cron.gate(['default']), r.vps.cron.gate(['default'])])
    const vid = idOn(r.vps, 'Hourly')
    expect(r.vps.engine.calls.filter((c) => c === `trigger ${vid}`)).toHaveLength(1)
    expect(r.vps.engine.calls.filter((c) => c === `resume ${vid}`)).toHaveLength(1)
    expect(r.running('Hourly')).toEqual(['vps'])
  })

  it("a move, or a look at a job's home, while a gate waits on the engine loses nothing of the gate's", async () => {
    const r = rig()
    r.mac.engine.write([job('m1'), job('m2', { name: 'Evening' })])
    await both(r, 2)
    await r.mac.cron.move('default', 'm1', 'vps')
    const { pause } = r.mac.engine.api
    let release = () => undefined as void
    const held = new Promise<void>((ok) => (release = ok))
    r.mac.engine.api.pause = async (p, id) => {
      await held
      return pause(p, id)
    }
    const gate = r.mac.cron.gate(['default'])
    await new Promise((ok) => setTimeout(ok, 5))
    expect(r.mac.cron.homeOf('default', 'm2')).toBe('mac')
    const moved = r.mac.cron.move('default', 'm2', 'vps')
    release()
    await Promise.all([gate, moved])
    r.mac.engine.api.pause = pause
    const st = readCronState(r.mac.syncDir)
    expect(st.syncPaused['default/m1']).toBe(true)
    expect(st.owner['default/m1']).toBe(false)
    expect(st.homes['default/m2']).toEqual({ home: 'vps', epoch: 1 })
    r.tick(HANDOVER_WAIT_MS + 1)
    await both(r, 3)
    expect(r.running('Morning')).toEqual(['vps'])
    expect(r.running('Evening')).toEqual(['vps'])
  })

  it('moved to a machine that cannot hold it: the home goes back one epoch up, the old home runs it again within the wait, the owner is told once', async () => {
    const r = rig()
    r.vps.engine.missing.add('/Users/anna/shop')
    r.mac.engine.write([job('m1', { workdir: '/Users/anna/shop' }), job('m2', { name: 'Other' })])
    await both(r, 2)
    // Its home is the Mac: nothing to tell on the VPS yet.
    expect(r.vps.told).toEqual([])
    await r.mac.cron.move('default', 'm1', 'vps')
    await both(r, 2)
    // Within the handover wait (the clock has not moved): back home on the Mac, running.
    expect(r.doc('m1')).toMatchObject({ home: 'mac', homeEpoch: 2 })
    expect(r.mac.cron.homeOf('default', 'm1')).toBe('mac')
    expect(r.vps.cron.homeOf('default', 'm1')).toBe('mac')
    expect(r.running('Morning')).toEqual(['mac'])
    expect(r.running('Other')).toEqual(['mac'])
    expect(r.vps.told).toEqual(['moveFailed default/m1 Morning'])
    // It settles: the next passes and the hourly retry change nothing, nor tell again.
    const head = r.store.head()
    r.tick(HOUR + 1)
    await both(r, 3)
    expect(r.running('Morning')).toEqual(['mac'])
    expect(r.doc('m1')).toMatchObject({ home: 'mac', homeEpoch: 2 })
    expect(r.vps.told).toHaveLength(1)
    const settledHead = r.store.head()
    expect(settledHead).toBeGreaterThanOrEqual(head)
    for (let i = 0; i < 4; i++) {
      r.tick(30_000)
      await both(r)
    }
    expect(r.store.head()).toBe(settledHead)
    // From the VPS's own screen, to the VPS: refused at once.
    expect(await code(() => r.vps.cron.move('default', 'm1', 'vps'))).toBe('cron.move.cannotHold')
    expect(r.vps.cron.homeOf('default', 'm1')).toBe('mac')
  })

  it('after a refused move, once what was missing is there, the move from that machine goes through at once', async () => {
    const r = rig()
    r.vps.engine.missing.add('/Users/anna/shop')
    r.mac.engine.write([job('m1', { workdir: '/Users/anna/shop' })])
    await both(r, 2)
    await r.mac.cron.move('default', 'm1', 'vps')
    await both(r, 2)
    expect(r.running('Morning')).toEqual(['mac'])
    // The owner copies the folder to the VPS and moves the job again, from the VPS's screen, well within the hour.
    r.vps.engine.missing.clear()
    r.tick(60_000)
    await r.vps.cron.move('default', 'm1', 'vps')
    expect(r.vps.cron.homeOf('default', 'm1')).toBe('vps')
    await both(r, 2)
    expect(r.doc('m1')).toMatchObject({ home: 'vps', homeEpoch: 3 })
    expect(r.running('Morning')).toEqual(['vps'])
    expect(r.vps.told).toEqual(['moveFailed default/m1 Morning'])
  })

  it('moved before the new home ever saw it, and it cannot hold it: the home still goes back, told once as a failed move', async () => {
    const r = rig()
    r.mac.engine.write([job('m0', { name: 'Seen' })])
    await both(r, 2)
    r.vps.engine.missing.add('/Users/anna/shop')
    r.mac.engine.write([...r.mac.engine.read(), job('m1', { workdir: '/Users/anna/shop' })])
    await r.mac.cron.move('default', 'm1', 'vps')
    await both(r, 2)
    expect(r.doc('m1')).toMatchObject({ home: 'mac', homeEpoch: 2 })
    expect(r.running('Morning')).toEqual(['mac'])
    expect(r.vps.told).toEqual(['moveFailed default/m1 Morning'])
  })

  it('a doc with its home here at epoch 0 that this machine cannot hold is not sent back (it was never moved)', async () => {
    const r = rig()
    r.mac.engine.missing.add('/srv/shop')
    r.vps.engine.write([job('v1', { name: 'Here', workdir: '/srv/shop' })])
    // The VPS made it (home vps@0); the Mac cannot hold it: refused as before, the home stays the VPS. Nothing to tell
    // on the Mac: the job need not run there.
    await both(r, 3)
    expect(r.doc('v1')).toMatchObject({ home: 'vps', homeEpoch: 0 })
    expect(r.running('Here')).toEqual(['vps'])
    expect(r.mac.told).toEqual([])
  })
})

describe('a missed run (spec 2026-12-18 decision 3)', () => {
  const both = async (r: Rig, n = 1) => {
    for (let i = 0; i < n; i++) for (const m of [r.mac, r.vps]) await m.pass()
  }
  const idOn = (m: Machine, name: string) => m.engine.read().find((j) => j.name === name)!.id
  const code = async (f: () => Promise<unknown>): Promise<string | null> => {
    try {
      await f()
      return null
    } catch (e) {
      return (e as { errorCode?: string }).errorCode ?? String(e)
    }
  }
  /** Local wall clock: the schedules are read in local time. */
  const localAt = (day: number, h: number, m = 0) => new Date(2026, 11, day, h, m).getTime()
  const to = (r: Rig, t: number) => r.tick(t - r.now())

  it('the VPS holds the Mac\'s job; with the Mac away past the run time and its grace it is missed, once per job, named', async () => {
    const r = rig()
    r.mac.engine.write([job('m1', { last_run_at: new Date(localAt(12, 9)).toISOString() })])
    await both(r, 2)
    const seen = r.now()
    expect(await r.vps.cron.missed(['default'], seen)).toEqual([])
    to(r, localAt(13, 9, 5))
    expect(await r.vps.cron.missed(['default'], seen)).toEqual([])
    to(r, localAt(13, 9, 11))
    expect(await r.vps.cron.missed(['default'], seen)).toEqual([{ profile: 'default', uid: 'm1', due: localAt(13, 9), name: 'Morning' }])
    // The Mac runs its own jobs: it lists none of them.
    expect(await r.mac.cron.missed(['default'], null)).toEqual([])
    // The home seen again: the item stays until a newer run comes from it.
    expect(await r.vps.cron.missed(['default'], localAt(13, 10))).toEqual([{ profile: 'default', uid: 'm1', due: localAt(13, 9), name: 'Morning' }])
  })

  it('the home publishes its last run per job; a run that covers the missed time clears the item at the next pass, and one never raises it', async () => {
    const r = rig()
    r.mac.engine.write([job('m1'), job('m2', { name: 'Esti' })])
    await both(r, 2)
    const seen = r.now()
    to(r, localAt(13, 9, 11))
    expect((await r.vps.cron.missed(['default'], seen)).map((m) => m.uid)).toEqual(['m1', 'm2'])
    // The Mac was only cut off: it ran both jobs, and tells so with its next pass.
    r.mac.engine.ran('m1', localAt(13, 9))
    r.mac.engine.ran('m2', localAt(13, 9))
    await r.mac.pass()
    const doc = r.store.doc('bot/default/cronlast-mac.json')
    expect(JSON.parse(doc!.content.toString('utf8'))).toEqual({ by: 'mac', runs: { m1: localAt(13, 9), m2: localAt(13, 9) } })
    await r.vps.pass()
    expect(await r.vps.cron.missed(['default'], seen)).toEqual([])
    // Stripped before every engine call: no engine sees it, and the VPS sends the Mac's doc on as it came.
    for (const m of [r.mac, r.vps]) for (const j of m.engine.read()) expect(j).not.toHaveProperty('runs')
    const head = r.store.head()
    await both(r, 2)
    expect(r.store.head()).toBe(head)
    // Next day: the Mac's published run is older than the new run time, the Mac away again: missed.
    to(r, localAt(14, 9, 11))
    expect((await r.vps.cron.missed(['default'], localAt(13, 9, 30))).map((m) => m.uid)).toEqual(['m1', 'm2'])
  })

  it('a pass that did not reach the other machine raises nothing new (a Mac waking offline)', async () => {
    const r = rig()
    r.vps.engine.write([job('v1', { name: 'Report' })])
    await both(r, 2)
    await r.mac.cron.missed(['default'], r.now())
    to(r, localAt(13, 9, 11))
    expect(await r.mac.cron.missed(['default'], null, { reached: false, onlineSince: null })).toEqual([])
    expect(await r.mac.cron.missed(['default'], null, { reached: false, onlineSince: localAt(13, 9, 10) })).toEqual([])
    // Online the whole time, the VPS not reached: told.
    expect(await r.mac.cron.missed(['default'], null, { reached: false, onlineSince: r.now() - HOUR })).toEqual([{ profile: 'default', uid: 'v1', due: localAt(13, 9), name: 'Report' }])
  })

  it('the last time the home was seen is kept over a restart (the Mac knows the VPS only while it answers)', async () => {
    const r = rig()
    r.vps.engine.write([job('v1', { name: 'Report' })])
    await both(r, 2)
    expect(await r.mac.cron.missed(['default'], r.now())).toEqual([])
    r.mac.restart()
    to(r, localAt(13, 9, 11))
    expect(await r.mac.cron.missed(['default'], null)).toEqual([{ profile: 'default', uid: 'v1', due: localAt(13, 9), name: 'Report' }])
  })

  it('run here once: triggered here, held again at once, the home unchanged; the same missed time is not offered again', async () => {
    const r = rig()
    r.mac.engine.write([job('m1')])
    await both(r, 2)
    const seen = r.now()
    to(r, localAt(13, 9, 11))
    expect(await r.vps.cron.missed(['default'], seen)).toHaveLength(1)
    const vid = idOn(r.vps, 'Morning')
    await r.vps.cron.runHere('default', 'm1')
    expect(r.vps.engine.calls.slice(-2)).toEqual([`trigger ${vid}`, `pause ${vid}`])
    expect(r.vps.engine.read()).toMatchObject([{ enabled: false }])
    expect(r.vps.cron.homeOf('default', vid)).toBe('mac')
    // A second tap (another screen) for the same time does nothing.
    await r.vps.cron.runHere('default', 'm1')
    expect(r.vps.engine.calls.filter((c) => c === `trigger ${vid}`)).toHaveLength(1)
    expect(r.vps.cron.elsewhere('default', vid)).toEqual({ paused: false })
    expect(await r.vps.cron.missed(['default'], seen)).toEqual([])
    await r.vps.pass()
    expect(r.vps.engine.calls.filter((c) => c === `trigger ${vid}`)).toHaveLength(1)
    expect(r.running('Morning')).toEqual(['mac'])
    // The next day's run, missed too, is offered again.
    to(r, localAt(14, 9, 11))
    expect(await r.vps.cron.missed(['default'], seen)).toEqual([{ profile: 'default', uid: 'm1', due: localAt(14, 9), name: 'Morning' }])
  })

  it('the engine runs the job inside the trigger request: run here does not wait for it, holds no lock meanwhile, and the gate holds the job again', async () => {
    const r = rig()
    r.mac.engine.write([job('m1')])
    await both(r, 2)
    const seen = r.now()
    to(r, localAt(13, 9, 11))
    await r.vps.cron.missed(['default'], seen)
    const vid = idOn(r.vps, 'Morning')
    let sent = 0
    // As the engine: claimed (and resumed) at once, then the whole run in the request, longer than any timeout.
    r.vps.engine.api.trigger = (_p, id) => {
      sent++
      r.vps.engine.write(r.vps.engine.read().map((j) => (j.id === id ? { ...j, enabled: true, state: 'scheduled', paused_at: null } : j)))
      return new Promise(() => undefined)
    }
    await r.vps.cron.runHere('default', 'm1')
    expect(sent).toBe(1)
    expect(await r.vps.cron.missed(['default'], seen)).toEqual([])
    // Not held: the gate runs, and holds the job again (its run goes on in the engine).
    await r.vps.cron.gate(['default'])
    expect(r.vps.engine.read().find((j) => j.id === vid)).toMatchObject({ enabled: false })
    await r.vps.cron.runHere('default', 'm1')
    expect(sent).toBe(1)
  })

  it('a long run here once that ends holds the job again by itself, without waiting for a gate (it may not come: a version skew)', async () => {
    const r = rig()
    r.mac.engine.write([job('m1')])
    await both(r, 2)
    const seen = r.now()
    to(r, localAt(13, 9, 11))
    await r.vps.cron.missed(['default'], seen)
    const vid = idOn(r.vps, 'Morning')
    let finish: () => void = () => undefined
    r.vps.engine.api.trigger = (_p, id) => {
      r.vps.engine.write(r.vps.engine.read().map((j) => (j.id === id ? { ...j, enabled: true, state: 'scheduled', paused_at: null } : j)))
      return new Promise<void>((res) => (finish = res))
    }
    await r.vps.cron.runHere('default', 'm1')
    expect(r.vps.engine.read().find((j) => j.id === vid)).toMatchObject({ enabled: true })
    finish()
    await new Promise((res) => setTimeout(res, 10))
    expect(r.vps.engine.read().find((j) => j.id === vid)).toMatchObject({ enabled: false })
  })

  it('a trigger refused at once is told; the time counts as handled all the same (the request was sent)', async () => {
    const r = rig()
    r.mac.engine.write([job('m1')])
    await both(r, 2)
    const seen = r.now()
    to(r, localAt(13, 9, 11))
    await r.vps.cron.missed(['default'], seen)
    r.vps.engine.api.trigger = async () => {
      throw new EngineHttpError(409, 'already running')
    }
    await expect(r.vps.cron.runHere('default', 'm1')).rejects.toThrow()
    expect(await r.vps.cron.missed(['default'], seen)).toEqual([])
  })

  it('a held job found running (a trigger here resumed it) is paused again by the gate', async () => {
    const r = rig()
    r.mac.engine.write([job('m1')])
    await both(r, 2)
    const vid = idOn(r.vps, 'Morning')
    await r.vps.engine.api.trigger('default', vid)
    expect(r.running('Morning')).toEqual(['mac', 'vps'])
    await r.vps.pass()
    expect(r.running('Morning')).toEqual(['mac'])
    expect(r.vps.cron.elsewhere('default', vid)).toEqual({ paused: false })
  })

  it('a job the owner paused, or one moved here, is not missed; a removed job leaves no state', async () => {
    const r = rig()
    r.mac.engine.write([job('m1'), job('m2', { name: 'Esti', schedule: { kind: 'cron', expr: '0 9 * * *', display: '0 9 * * *' } })])
    await both(r, 2)
    const seen = r.now()
    r.vps.cron.ownerPause('default', idOn(r.vps, 'Morning'), true)
    to(r, localAt(13, 9, 11))
    expect(await r.vps.cron.missed(['default'], seen)).toEqual([{ profile: 'default', uid: 'm2', due: localAt(13, 9), name: 'Esti' }])
    await r.vps.cron.move('default', 'm2', 'vps')
    expect(await r.vps.cron.missed(['default'], seen)).toEqual([])
    // A tap on an item left from before the move: it runs here by its schedule now, not once more.
    expect(await code(() => r.vps.cron.runHere('default', 'm2'))).toBe('cron.missed.notHeld')
    await r.vps.cron.writeVirtual('default', 'cron/m2.json', null)
    const st = readCronState(r.vps.syncDir) as unknown as { missed: Record<string, number>; missedDone: Record<string, number> }
    expect(Object.keys(st.missed)).toEqual([])
    expect(Object.keys(st.missedDone)).toEqual([])
  })

  it('move here and run here work by uid for a job this machine knows only as refused (not made here): tried again, refused with cron.move.cannotHold while it still cannot hold it', async () => {
    const r = rig()
    r.vps.engine.missing.add('/srv/shop')
    r.mac.engine.write([job('m1', { workdir: '/srv/shop' })])
    await both(r, 2)
    expect(r.vps.engine.read()).toEqual([])
    const seen = r.now()
    to(r, localAt(13, 9, 11))
    expect(await r.vps.cron.missed(['default'], seen)).toEqual([{ profile: 'default', uid: 'm1', due: localAt(13, 9), name: 'Morning' }])
    expect(await code(() => r.vps.cron.runHere('default', 'm1'))).toBe('cron.move.cannotHold')
    expect(await code(() => r.vps.cron.move('default', 'm1', 'vps'))).toBe('cron.move.cannotHold')
    r.vps.engine.missing.clear()
    await r.vps.cron.runHere('default', 'm1')
    const vid = idOn(r.vps, 'Morning')
    expect(r.vps.engine.calls.slice(-2)).toEqual([`trigger ${vid}`, `pause ${vid}`])
    expect(r.vps.cron.homeOf('default', vid)).toBe('mac')
    expect(r.running('Morning')).toEqual(['mac'])
  })
})

describe('B7: the VPS back after being away does not run a missed run the Mac may have offered', () => {
  const both = async (r: Rig, n = 1) => {
    for (let i = 0; i < n; i++) for (const m of [r.mac, r.vps]) await m.pass()
  }
  const idOn = (m: Machine, name: string) => m.engine.read().find((j) => j.name === name)!.id
  const localAt = (day: number, h: number, m = 0) => new Date(2026, 11, day, h, m).getTime()
  const to = (r: Rig, t: number) => r.tick(t - r.now())
  /** The VPS's gateway start after being away: its ExecStartPre step, before any brain pass. */
  const backAtStart = (r: Rig, m: Machine) => holdMissedAtStart({ home: m.home, profiles: ['default'], homeOf: localHomeOf(m.syncDir, 'vps'), now: r.now(), lock: async (_d, fn) => fn(), log: () => undefined })
  /** A VPS job that ran yesterday at nine; the VPS goes away before today's run. */
  async function away() {
    const r = rig()
    r.vps.engine.write([job('v1', { name: 'Report', last_run_at: new Date(localAt(12, 9)).toISOString(), next_run_at: new Date(localAt(13, 9)).toISOString() })])
    await both(r, 2)
    // As the engine keeps it (the fake one stores its clock): today's nine o'clock run.
    r.vps.engine.write(r.vps.engine.read().map((j) => ({ ...j, next_run_at: new Date(localAt(13, 9)).toISOString() })))
    const seen = r.now()
    to(r, localAt(13, 9, 11))
    expect(await r.mac.cron.missed(['default'], seen)).toEqual([{ profile: 'default', uid: 'v1', due: localAt(13, 9), name: 'Report' }])
    return { r, seen, mid: idOn(r.mac, 'Report'), vid: idOn(r.vps, 'Report') }
  }

  it('moved to the Mac while the VPS was down: the VPS holds the missed run at its start, learns of the move, and never runs it', async () => {
    const { r, mid, vid } = await away()
    // "Move here" on the Mac; the hub (on the VPS) is away: the Mac's gate alone takes it over after the wait.
    await r.mac.cron.move('default', mid, 'mac')
    await r.mac.gateOnly()
    r.tick(HANDOVER_WAIT_MS + 1)
    await r.mac.gateOnly()
    expect(r.running('Report')).toEqual(['mac', 'vps'])
    // The VPS starts: before its gateway, the run late by the grace or more is held.
    to(r, localAt(13, 9, 20))
    expect((await backAtStart(r, r.vps)).held).toBe(1)
    expect(r.running('Report')).toEqual(['mac'])
    // Its brain's first pass, before the Mac talked to it: still held, and not as the owner's pause.
    await r.vps.pass()
    expect(r.running('Report')).toEqual(['mac'])
    expect(r.doc('v1')).toMatchObject({ paused: false, home: 'vps' })
    // The Mac reaches the hub again: the move arrives, the VPS keeps the job held for the Mac.
    await r.mac.pass()
    await r.vps.pass()
    r.tick(HANDOVER_WAIT_MS + 1)
    await both(r, 2)
    expect(r.running('Report')).toEqual(['mac'])
    expect(r.vps.engine.calls.filter((c) => c.startsWith(`resume ${vid}`) || c.startsWith(`trigger ${vid}`))).toEqual([])
    expect(r.doc('v1')).toMatchObject({ paused: false, home: 'mac' })
  })

  it('I-B7: a short outage (under the missed grace), the job moved from its menu meanwhile and run by the Mac\'s handover: the VPS never runs it too', async () => {
    const r = rig()
    const hourly = { kind: 'cron', expr: '0 * * * *', display: '0 * * * *' }
    r.vps.engine.write([job('v1', { name: 'Hourly', schedule: hourly, last_run_at: new Date(localAt(13, 9)).toISOString() })])
    await both(r, 2)
    r.vps.engine.write(r.vps.engine.read().map((j) => ({ ...j, next_run_at: new Date(localAt(13, 10)).toISOString() })))
    // The VPS stops at 9:58 (its ticker's last beat); at 10:01 the owner moves the job from its menu.
    to(r, localAt(13, 9, 58))
    fs.writeFileSync(join(r.vps.home, 'cron', 'ticker_heartbeat'), `${r.now() / 1000} 4242`)
    to(r, localAt(13, 10, 1))
    await r.mac.cron.move('default', idOn(r.mac, 'Hourly'), 'mac')
    await r.mac.gateOnly()
    to(r, localAt(13, 10, 4) + 1)
    await r.mac.gateOnly()
    // The Mac took it over after its wait: it runs it from now (its engine fires the job from here on).
    expect(r.running('Hourly')).toEqual(['mac', 'vps'])
    // The VPS starts at 10:04: the 10:00 run is only four minutes late, but the VPS was away: held.
    expect((await backAtStart(r, r.vps)).held).toBe(1)
    await r.vps.pass()
    await r.mac.pass()
    await r.vps.pass()
    r.tick(HANDOVER_WAIT_MS + 1)
    await both(r, 2)
    expect(r.running('Hourly')).toEqual(['mac'])
    const vid = idOn(r.vps, 'Hourly')
    expect(r.vps.engine.calls.filter((c) => c === `resume ${vid}` || c === `trigger ${vid}`)).toEqual([])
  })

  it('B9 (trial replay): a held job moved to the Mac loses the start step\'s mark; a gateway start 30 min later leaves it paused, never on both', async () => {
    const r = rig()
    const hourly = { kind: 'cron', expr: '0 * * * *', display: '0 * * * *' }
    r.vps.engine.write([job('v1', { name: 'D', schedule: hourly, last_run_at: new Date(localAt(13, 9)).toISOString() })])
    await both(r, 2)
    r.vps.engine.write(r.vps.engine.read().map((j) => ({ ...j, next_run_at: new Date(localAt(13, 10)).toISOString() })))
    // VM down 9:58; D moved to the Mac from its menu at 10:01; the Mac takes it over after its wait.
    to(r, localAt(13, 9, 58))
    fs.writeFileSync(join(r.vps.home, 'cron', 'ticker_heartbeat'), `${r.now() / 1000} 4242`)
    to(r, localAt(13, 10, 1))
    await r.mac.cron.move('default', idOn(r.mac, 'D'), 'mac')
    await r.mac.gateOnly()
    to(r, localAt(13, 10, 4) + 1)
    await r.mac.gateOnly()
    // VM back 10:04: held at the start, the move arrives.
    expect((await backAtStart(r, r.vps)).held).toBe(1)
    await r.vps.pass()
    await r.mac.pass()
    await r.vps.pass()
    const vid = idOn(r.vps, 'D')
    // (a) Held for the Mac now with the sync's own pause: the start step's mark is gone.
    expect(r.vps.engine.read().find((j) => j.id === vid)).toMatchObject({ enabled: false })
    expect(r.vps.engine.read().find((j) => j.id === vid)!.paused_reason).not.toBe(BACK_HOLD_REASON)
    // A plain gateway restart 35 min later (its ticker beat just now): nothing released, D stays on the Mac only.
    r.tick(35 * 60_000)
    fs.writeFileSync(join(r.vps.home, 'cron', 'ticker_heartbeat'), `${(r.now() - 10_000) / 1000} 4242`)
    expect(await backAtStart(r, r.vps)).toEqual({ held: 0, released: 0 })
    expect(r.running('D')).toEqual(['mac'])
  })

  it('N-R10: the engine does not answer the re-pause yet: the pass goes on, the job stays paused with its mark until a later pass', async () => {
    const r = rig()
    r.vps.engine.write([job('v1', { name: 'D', last_run_at: new Date(localAt(12, 9)).toISOString() })])
    await both(r, 2)
    moveByHand(r.vps, 'v1', 'mac')
    const vid = idOn(r.vps, 'D')
    r.vps.engine.write(r.vps.engine.read().map((j) => ({ ...j, enabled: false, state: 'paused', paused_at: new Date(r.now()).toISOString(), paused_reason: BACK_HOLD_REASON })))
    const pause = r.vps.engine.api.pause
    r.vps.engine.api.pause = async () => {
      throw new Error('engine not up')
    }
    await expect(r.vps.gateOnly()).resolves.toBeUndefined()
    expect(r.vps.engine.read().find((j) => j.id === vid)).toMatchObject({ enabled: false, paused_reason: BACK_HOLD_REASON })
    r.vps.engine.api.pause = pause
    await r.vps.gateOnly()
    expect(r.vps.engine.read().find((j) => j.id === vid)!.paused_reason).not.toBe(BACK_HOLD_REASON)
  })

  it('N-R11: an engine call failing for one job ends neither the pass nor its save: the other jobs go on, that one is tried again next pass', async () => {
    const r = rig()
    r.mac.engine.write([job('m1', { name: 'One' }), job('m2', { name: 'Two' })])
    await both(r, 2)
    // Both run on the VPS too (as in the B1 window): the gate must pause them.
    const st = readCronState(r.vps.syncDir)
    fs.writeFileSync(join(r.vps.syncDir, 'cron-state.json'), JSON.stringify({ ...st, syncPaused: {}, owner: {} }))
    r.vps.engine.write(r.vps.engine.read().map((j) => ({ ...j, enabled: true, state: 'scheduled', paused_at: null })))
    const one = idOn(r.vps, 'One')
    const pause = r.vps.engine.api.pause
    r.vps.engine.api.pause = async (p, id) => {
      if (id === one) throw new Error('engine refused')
      return pause(p, id)
    }
    await expect(r.vps.gateOnly()).resolves.toBeUndefined()
    expect(r.running('Two')).toEqual(['mac'])
    expect(r.running('One')).toEqual(['mac', 'vps'])
    // Its state is as before the failed call: not taken for the owner's pause.
    expect(readCronState(r.vps.syncDir).syncPaused[`default/${one}`]).toBeUndefined()
    r.vps.engine.api.pause = pause
    await r.vps.gateOnly()
    expect(r.running('One')).toEqual(['mac'])
    expect(r.vps.cron.elsewhere('default', one)).toEqual({ paused: false })
  })

  /** Two Mac jobs held on the VPS; the first one found running there, so the gate pauses it again, and that call fails. */
  async function failingRepause(during: (r: Rig) => void) {
    const r = rig()
    r.mac.engine.write([job('m1', { name: 'One' }), job('m2', { name: 'Two' }), job('m3', { name: 'Three' })])
    await both(r, 2)
    const one = idOn(r.vps, 'One')
    const three = idOn(r.vps, 'Three')
    // Three runs on the VPS too, unheld (as in the B1 window): the gate holds it after One, so this pass saves.
    const st = readCronState(r.vps.syncDir) as unknown as { syncPaused: Record<string, true>; owner: Record<string, boolean> }
    delete st.syncPaused[`default/${three}`]
    delete st.owner['default/m3']
    fs.writeFileSync(join(r.vps.syncDir, 'cron-state.json'), JSON.stringify(st))
    r.vps.engine.write(r.vps.engine.read().map((j) => (j.id === one || j.id === three ? { ...j, enabled: true, state: 'scheduled', paused_at: null } : j)))
    const pause = r.vps.engine.api.pause
    r.vps.engine.api.pause = async (p, id) => {
      if (id !== one) return pause(p, id)
      during(r)
      throw new Error('engine refused')
    }
    await expect(r.vps.gateOnly()).resolves.toBeUndefined()
    r.vps.engine.api.pause = pause
    return { r, one, two: idOn(r.vps, 'Two') }
  }

  it('N-R12: an owner pause made during another job\'s failing call is kept', async () => {
    let two = ''
    const { r } = await failingRepause((r) => {
      two = idOn(r.vps, 'Two')
      expect(r.vps.cron.ownerPause('default', two, true)).toBe(true)
    })
    expect(r.vps.cron.elsewhere('default', two)).toEqual({ paused: true })
    expect((readCronState(r.vps.syncDir) as unknown as { owner: Record<string, boolean> }).owner['default/m2']).toBe(true)
    expect(r.running('Three')).toEqual(['mac'])
    // The failing job is held again at the next pass, as before.
    await r.vps.gateOnly()
    expect(r.running('One')).toEqual(['mac'])
  })

  it('N-R12: an owner pause of the failing job itself, made during its call, is kept', async () => {
    let one = ''
    const { r } = await failingRepause((r) => {
      one = idOn(r.vps, 'One')
      expect(r.vps.cron.ownerPause('default', one, true)).toBe(true)
    })
    expect(r.vps.cron.elsewhere('default', one)).toEqual({ paused: true })
  })

  it('N-R12: a bot renamed during another job\'s failing call stays renamed', async () => {
    const { r } = await failingRepause((r) => r.vps.cron.renamed('default', 'ops'))
    const st = readCronState(r.vps.syncDir) as unknown as { map: Record<string, unknown>; syncPaused: Record<string, true> }
    expect(Object.keys(st.map)).toEqual(['ops'])
    // The failing job's hold, renamed with its bot, is not put back under the old name.
    expect(Object.keys(st.syncPaused).filter((k) => k.startsWith('default/') && k !== `default/${idOn(r.vps, 'Three')}`)).toEqual([])
  })

  it('N-R11: jobs held at the start are taken over and saved before any engine call, even when every call fails', async () => {
    const { r, vid } = await away()
    to(r, localAt(13, 9, 20))
    await backAtStart(r, r.vps)
    // Past the wait already (as after a long brain outage): the gate resumes at once, and the engine refuses.
    r.tick(HANDOVER_WAIT_MS + 1)
    const resume = r.vps.engine.api.resume
    r.vps.engine.api.resume = async () => {
      throw new Error('engine not up')
    }
    await expect(r.vps.gateOnly()).resolves.toBeUndefined()
    const st = readCronState(r.vps.syncDir) as unknown as { backHold: Record<string, number>; syncPaused: Record<string, true> }
    expect(Object.keys(st.backHold)).toEqual(['default/v1'])
    expect(st.syncPaused[`default/${vid}`]).toBe(true)
    r.vps.engine.api.resume = resume
    await r.vps.gateOnly()
    expect(r.running('Report')).toEqual(['vps'])
  })

  it('B9 (b): a stale hold whose job\'s home is the Mac (the brain never ran the gate) is not released by the start step', async () => {
    const r = rig()
    r.vps.engine.write([job('v1', { name: 'D', last_run_at: new Date(localAt(12, 9)).toISOString() })])
    await both(r, 2)
    // The move came in (the home is the Mac in the VPS's synced state), but no gate ran after it: the mark is still there.
    moveByHand(r.vps, 'v1', 'mac')
    const vid = idOn(r.vps, 'D')
    r.vps.engine.write(r.vps.engine.read().map((j) => ({ ...j, enabled: false, state: 'paused', paused_at: new Date(r.now()).toISOString(), paused_reason: BACK_HOLD_REASON, next_run_at: new Date(r.now() - 60_000).toISOString() })))
    r.tick(STALE_HOLD_MS + 60_000)
    fs.writeFileSync(join(r.vps.home, 'cron', 'ticker_heartbeat'), `${(r.now() - 10_000) / 1000} 4242`)
    expect(await backAtStart(r, r.vps)).toEqual({ held: 0, released: 0 })
    expect(r.vps.engine.read().find((j) => j.id === vid)).toMatchObject({ enabled: false, paused_reason: BACK_HOLD_REASON })
  })

  it('a normal restart (the ticker beat a few seconds ago) holds nothing: the engine runs the due job as before', async () => {
    const { r } = await away()
    to(r, localAt(13, 9, 20))
    fs.writeFileSync(join(r.vps.home, 'cron', 'ticker_heartbeat'), `${(r.now() - 30_000) / 1000} 4242`)
    expect((await backAtStart(r, r.vps)).held).toBe(0)
    expect(r.running('Report')).toEqual(['vps'])
  })

  it('run here once on the Mac: the VPS, back, resumes the job without its missed run (from its next run time)', async () => {
    const { r, mid, vid } = await away()
    await r.mac.cron.runHere('default', 'v1')
    r.mac.engine.ran(mid, localAt(13, 9, 12))
    to(r, localAt(13, 9, 20))
    expect((await backAtStart(r, r.vps)).held).toBe(1)
    await r.vps.pass()
    await r.mac.pass()
    await r.vps.pass()
    expect(r.running('Report')).toEqual([])
    r.tick(HANDOVER_WAIT_MS + 1)
    await r.vps.pass()
    expect(r.running('Report')).toEqual(['vps'])
    // Its run time dropped under the engine lock while still paused, then resumed (the engine computes it from now): no
    // tick in between can fire the run the Mac already ran.
    expect(r.vps.engine.calls.at(-1)).toBe(`resume ${vid}`)
    expect(r.vps.engine.read()[0].next_run_at).toBe(r.now())
  })

  it('N-R6: the engine lock busy for one job: the rest of the pass goes on, that job keeps its hold and is released at the next pass', async () => {
    const { r, mid, vid } = await away()
    await r.mac.cron.runHere('default', 'v1')
    r.mac.engine.ran(mid, localAt(13, 9, 12))
    to(r, localAt(13, 9, 20))
    // A second VPS job, due too, held at the same start.
    r.vps.engine.write([...r.vps.engine.read(), job('v9', { name: 'Other', next_run_at: new Date(localAt(13, 9)).toISOString() })])
    expect((await backAtStart(r, r.vps)).held).toBe(2)
    await r.vps.pass()
    await r.mac.pass()
    await r.vps.pass()
    r.tick(HANDOVER_WAIT_MS + 1)
    r.vps.lockBusy.on = true
    await r.vps.pass()
    expect(r.running('Other')).toEqual(['vps'])
    expect(r.running('Report')).toEqual([])
    expect(r.vps.engine.read().find((j) => j.id === vid)).toMatchObject({ next_run_at: new Date(localAt(13, 9)).toISOString() })
    r.vps.lockBusy.on = false
    await r.vps.pass()
    expect(r.running('Report')).toEqual(['vps'])
    expect(r.vps.engine.read().find((j) => j.id === vid)!.next_run_at).toBe(r.now())
  })

  it('nobody acted on it: after the wait the VPS resumes it with its run time kept, so the engine runs it once late, as it would have', async () => {
    const { r, vid } = await away()
    to(r, localAt(13, 9, 20))
    expect((await backAtStart(r, r.vps)).held).toBe(1)
    await r.vps.pass()
    await r.mac.pass()
    await r.vps.pass()
    expect(r.running('Report')).toEqual([])
    r.tick(HANDOVER_WAIT_MS + 1)
    await r.vps.pass()
    expect(r.running('Report')).toEqual(['vps'])
    expect(r.vps.engine.calls.at(-1)).toBe(`resume ${vid}`)
    expect(r.vps.engine.read()[0]).toMatchObject({ next_run_at: new Date(localAt(13, 9)).toISOString() })
  })

  it('M-B7d: the clock set back after the start does not stretch the hold: the wait counts from the first pass that sees it', async () => {
    const { r, vid } = await away()
    to(r, localAt(13, 9, 20))
    await backAtStart(r, r.vps)
    // NTP corrects the clock two hours back after the step ran.
    r.tick(-2 * HOUR)
    await r.vps.pass()
    r.tick(HANDOVER_WAIT_MS + 1)
    await r.vps.pass()
    expect(r.vps.engine.calls.at(-1)).toBe(`resume ${vid}`)
  })

  it('the owner pauses it during the hold: it stays paused after the wait, as the owner\'s', async () => {
    const { r, vid } = await away()
    to(r, localAt(13, 9, 20))
    await backAtStart(r, r.vps)
    await r.vps.pass()
    expect(r.vps.cron.ownerPause('default', vid, true)).toBe(true)
    r.tick(HANDOVER_WAIT_MS + 1)
    await both(r, 2)
    expect(r.running('Report')).toEqual([])
    expect(r.vps.engine.calls.filter((c) => c === `resume ${vid}`)).toEqual([])
    expect(r.doc('v1')).toMatchObject({ paused: true })
  })
})
