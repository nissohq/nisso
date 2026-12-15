// @vitest-environment node
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EngineHttpError } from '../../main/engine-api/http'
import { configSync } from './config-sync'
import { cronSync, HANDOVER_WAIT_MS, intervalMs, jobDef, readCronState, scheduleText, type CronApi, type Selection } from './cron-sync'
import { openDocStore, wireDoc, type DocStore } from './doc-store'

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
  const api: CronApi = {
    async create(_p, body) {
      check(body)
      const id = `${prefix}${++n}`
      const paused = body.paused === true
      const { paused: _x, schedule, repeat, ...rest } = body
      write([...read(), { id, ...rest, schedule: sched(String(schedule)), repeat: { times: repeat ?? null, completed: 0 }, enabled: !paused, state: paused ? 'paused' : 'scheduled', last_run_at: null }])
      calls.push(`create ${id}`)
      return id
    },
    async update(_p, id, u) {
      check(u)
      calls.push(`update ${id} ${Object.keys(u).sort().join(',')}`)
      set(id, (j) => ({ ...j, ...u, ...(u.schedule ? { schedule: sched(String(u.schedule)), next_run_at: clock() } : {}) }))
    },
    async pause(_p, id) {
      calls.push(`pause ${id}`)
      set(id, (j) => ({ ...j, enabled: false, state: 'paused', paused_at: 'x' }))
    },
    async resume(_p, id) {
      calls.push(`resume ${id}`)
      set(id, (j) => ({ ...j, enabled: true, state: 'scheduled', paused_at: null }))
    },
    async remove(_p, id) {
      calls.push(`remove ${id}`)
      write(read().filter((j) => j.id !== id))
    },
    async trigger(_p, id) {
      calls.push(`trigger ${id}`)
    }
  }
  return { api, read, write, calls, missing, tries, ran: (id: string, at: number) => set(id, (j) => ({ ...j, last_run_at: new Date(at).toISOString() })) }
}

function rig() {
  const store = openDocStore(tmp())
  stores.push(store)
  const key = randomBytes(32)
  let clock = Date.UTC(2026, 11, 12, 12)
  let active: { machine: string | null; epoch: number | null } = { machine: null, epoch: null }
  const machine = (self: string, prefix: string) => {
    const home = tmp()
    fs.mkdirSync(join(home, 'profiles'))
    const syncDir = tmp()
    const engine = fakeEngine(home, prefix, () => clock)
    // No selection yet: the Mac runs the jobs.
    const selected = (): Selection => ({ self: (active.machine ?? MAC) === self, epoch: active.epoch })
    const told: string[] = []
    const events = { refused: (p: string, uid: string, name: string) => void told.push(`refused ${p}/${uid} ${name}`), settled: (p: string, uid: string) => void told.push(`settled ${p}/${uid}`) }
    const open = () => cronSync({ syncDir, self, home: () => home, api: engine.api, selected, now: () => clock, log: () => undefined, events })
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
    return { self, home, syncDir, engine, told, get cron() { return cron }, restart: () => void (cron = open()), pass }
  }
  const mac = machine(MAC, 'm')
  const vps = machine(VPS, 'v')
  return {
    store,
    mac,
    vps,
    select: (m: string, epoch: number) => (active = { machine: m, epoch }),
    tick: (ms: number) => (clock += ms),
    now: () => clock
  }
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
    // The run state on the Mac changes every run; nothing travels for that.
    r.mac.engine.ran('m1', r.now())
    const before = r.store.head()
    await r.mac.pass()
    expect(r.store.head()).toBe(before)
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

  it('switching to the VPS: the Mac pauses with a last-run note; the VPS resumes from now, one catch-up run only for a job older than an interval', async () => {
    const r = rig()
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
    const r = rig()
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
    r.select(VPS, 1)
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

  it('a refused job is tried again at the start and every hour, and told once', async () => {
    const r = rig()
    r.vps.engine.missing.add('/srv/shop')
    r.mac.engine.write([job('m1', { workdir: '/srv/shop' })])
    const both = async () => {
      for (const m of [r.mac, r.vps]) await m.pass()
    }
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
    const { create } = r.vps.engine.api
    r.vps.engine.api.create = async () => {
      throw new Error('away')
    }
    await expect(r.vps.cron.retry(['default'])).rejects.toThrow('away')
    r.vps.engine.api.create = create
    await both()
    expect(tries()).toBe(before + 2)
    // The folder is there now: at the next start it is taken, as it is on the Mac and without another change.
    r.vps.engine.missing.clear()
    r.vps.restart()
    const head = r.store.head()
    for (let i = 0; i < 2; i++) await both()
    expect(r.vps.engine.read()).toMatchObject([{ name: 'Morning', workdir: '/srv/shop', enabled: false }])
    expect(r.vps.cron.elsewhere('default', 'v1')).toEqual({ paused: false })
    expect(r.store.head()).toBe(head)
    expect(r.vps.told).toEqual(['refused default/m1 Morning', 'settled default/m1'])
  })

  it('a refused job that is deleted or changed here is not told about any more', async () => {
    const r = rig()
    r.vps.engine.missing.add('/srv/shop')
    r.mac.engine.write([job('m1', { workdir: '/srv/shop' }), job('m2')])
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
    r.select(VPS, 1)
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
    r.select(VPS, 1)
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
    await expect(r.vps.cron.retry(['default'])).rejects.toThrow('away')
    expect(r.vps.engine.read()).toMatchObject([{ workdir: '/srv/shop', enabled: false }])
    const [doc] = r.vps.cron.virtualDocs('default')!
    expect(JSON.parse(doc.content.toString())).toMatchObject({ paused: false, workdir: '/srv/shop' })
    r.vps.engine.api.resume = resume
    for (let i = 0; i < 2; i++) await both()
    expect(r.vps.engine.read()).toMatchObject([{ workdir: '/srv/shop', enabled: true }])
    expect(r.mac.cron.elsewhere('default', 'm1')).toEqual({ paused: false })
    expect(r.vps.told).toEqual(['refused default/m1 Morning', 'settled default/m1'])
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
    const make = () => cronSync({ syncDir, self: VPS, home: () => home, api, selected: () => ({ self, epoch: 1 }), log: () => undefined })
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

  it('a renamed bot keeps its jobs: which is which, the pause of the sync, what was refused', async () => {
    const home = tmp()
    const bot = (name: string) => join(home, 'profiles', name)
    fs.mkdirSync(bot('kuto'), { recursive: true })
    const engine = fakeEngine(bot('kuto'), 'v', Date.now)
    engine.missing.add('/Users/anna/shop')
    const cron = cronSync({ syncDir: tmp(), self: VPS, home: () => home, api: engine.api, selected: () => ({ self: false, epoch: 1 }), log: () => undefined })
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
