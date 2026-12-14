// @vitest-environment node
import fs from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fixtureEngineHome, isolateHome, snapshotTree, tempUserData } from '../../main/engine/fixtures'
import { builtinLayout } from '../../main/engine/paths'
import { decodeError } from '../../shared/i18n/errors'
import type { HomeState } from '../../shared/homebase'
import { nodeExec } from '../exec'
import { machineId } from '../homebase/machine-id'
import { readHomeState, writeHomeState } from '../homebase/state'
import { localSide, restingDue, RESTING_DAYS } from './local-side'
import { readManifest } from './manifest'
import { fakeBuiltinEngine, fakeCounters, fakePg, seedUserData } from './test-support'

let home: string
let engineHome: string
let engineBefore: Record<string, string>
beforeEach(() => {
  home = isolateHome()
  engineHome = fixtureEngineHome(home)
  engineBefore = snapshotTree(engineHome)
})
afterEach(() => {
  // The user's own engine home is never touched by anything here.
  expect(snapshotTree(engineHome)).toEqual(engineBefore)
})

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn()
  } catch (e) {
    return decodeError(e)?.code
  }
  return undefined
}
async function codeOfAsync(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p
  } catch (e) {
    return decodeError(e)?.code ?? String(e)
  }
  return undefined
}

function side(userData: string, o: { engine?: ReturnType<typeof fakeBuiltinEngine>; packDir?: string } = {}) {
  const engine = o.engine ?? fakeBuiltinEngine(userData)
  const brain = { stopTimers: vi.fn(), startTimers: vi.fn(), setReadOnly: vi.fn() }
  const pg = fakePg(builtinLayout(userData))
  const probes = { chat: vi.fn(async () => true), hindsight: vi.fn(async () => true) }
  const s = localSide({ engine, userData, brain, pg, pgConn: () => ({ port: 5544, db: 'hindsight' }), tar: nodeExec(), counters: fakeCounters(userData), probes, now: () => 1_700_000_000_000, ...(o.packDir ? { packDir: o.packDir } : {}) })
  return { s, engine, brain, pg, probes }
}

const STATE = (o: Partial<HomeState> = {}): HomeState => ({ homeId: 'h-1', generation: 3, home: 'other', since: 1, peers: [], ...o })

describe('localSide', () => {
  it('executor refuses a protected home', () => {
    const ud = tempUserData()
    // The isolated ~/.hermes, directly, through a symlinked engine home, and an absolute HERMES_HOME.
    expect(codeOf(() => side(ud, { engine: fakeBuiltinEngine(ud, { home: engineHome }) }))).toBe('homebase.protectedHome')
    fs.mkdirSync(join(ud, 'engine'), { recursive: true })
    fs.symlinkSync(engineHome, join(ud, 'engine', 'home'))
    expect(codeOf(() => side(ud))).toBe('homebase.protectedHome')
    const other = join(home, 'custom-engine')
    fs.mkdirSync(other)
    vi.stubEnv('HERMES_HOME', other)
    try {
      expect(codeOf(() => side(tempUserData('B'), { engine: fakeBuiltinEngine(tempUserData('B'), { home: other }) }))).toBe('homebase.protectedHome')
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('refuses external mode (the owner\'s ~/.hermes never moves automatically)', () => {
    const ud = tempUserData()
    expect(codeOf(() => side(ud, { engine: fakeBuiltinEngine(ud, { mode: 'external', home: engineHome }) }))).toBe('homebase.externalRefused')
    expect(codeOf(() => side(ud, { engine: fakeBuiltinEngine(ud, { mode: 'external' }) }))).toBe('homebase.externalRefused')
  })

  it('info reports the pack, role, emptiness and sizes', async () => {
    const ud = tempUserData()
    seedUserData(ud)
    const info = await side(ud).s.info()
    expect(info).toMatchObject({ id: machineId(ud), packId: 'core-1.0.0', role: 'home', empty: false, state: null })
    expect(info.freeBytes).toBeGreaterThan(0)
    expect(info.estimateBytes).toBeGreaterThan(0)
    expect((await side(tempUserData('Fresh')).s.info()).empty).toBe(true)
  })

  it('the VPS (a fixed engine-pack dir, no installed runtime pack) reports that pack\'s id, so a move can match it', async () => {
    const ud = tempUserData('Vps')
    const packDir = join(ud, 'engine-pack')
    fs.mkdirSync(packDir, { recursive: true })
    const manifest = { id: 'e-0.23.6-0.9.1-core-2', kind: 'core', hermes: { version: '0.23.6', commit: 'a6d60eda', entry: 'hermes/bin/hermes' }, audit: { gatewayFleetIsolated: false }, updateMechanism: 'external' }
    fs.writeFileSync(join(packDir, 'pack.json'), JSON.stringify(manifest))
    expect((await side(ud, { packDir }).s.info()).packId).toBe('e-0.23.6-0.9.1-core-2')
    // Without one: 'none', as before.
    expect((await side(tempUserData('Vps2')).s.info()).packId).toBe('none')
  })

  it('pause and resume drive the engine and the brain', async () => {
    const ud = tempUserData()
    seedUserData(ud)
    const { s, engine, brain } = side(ud)
    await s.pause({ waitMs: 1000 })
    expect(brain.stopTimers).toHaveBeenCalled()
    expect(brain.setReadOnly).toHaveBeenCalledWith(true)
    await s.resume()
    expect(brain.startTimers).toHaveBeenCalled()
    expect(brain.setReadOnly).toHaveBeenLastCalledWith(false)
    const root = builtinLayout(ud).root
    expect(engine.calls).toEqual([`cli pause @${root}`, `cli resume @${root}`])
  })

  it('backup writes all artifacts and a manifest', async () => {
    const ud = tempUserData()
    seedUserData(ud)
    const { s, engine, pg } = side(ud)
    const dir = await s.scratch('move-1')
    expect(dir).toBe(join(builtinLayout(ud).root, 'move', 'move-1'))
    const m = await s.backup(dir)
    expect(fs.readdirSync(dir).sort()).toEqual(['brain.tar', 'hermes.zip', 'hindsight.dump', 'manifest.json'])
    expect(m.files.map((f) => f.name)).toEqual(['brain.tar', 'hermes.zip', 'hindsight.dump'])
    expect(m).toMatchObject({ packId: 'core-1.0.0', createdAt: 1_700_000_000_000, counts: { skills: 3, profiles: 2, inboxItems: 2, 'memories:nisso-default': 12 } })
    expect(readManifest(dir)).toEqual(m)
    expect(engine.calls).toContain(`cli backup -o ${join(dir, 'hermes.zip')} -k 0 @${builtinLayout(ud).root}`)
    expect(pg.calls).toEqual(['dump 5544 hindsight'])
    expect(await s.verifyFiles(dir)).toEqual([])
  })

  it('restore needs an empty engine home unless overwrite', async () => {
    const src = tempUserData('Src')
    seedUserData(src)
    const a = side(src).s
    const dir = await a.scratch('m')
    await a.backup(dir)

    const busy = tempUserData('Busy')
    seedUserData(busy)
    fs.writeFileSync(join(builtinLayout(busy).home, 'mine.txt'), 'keep')
    expect(await codeOfAsync(side(busy).s.restore(dir))).toBe('homebase.targetNotEmpty')
    // Overwrite moves the old home aside, never deletes it.
    await side(busy).s.restore(dir, { overwrite: true })
    const aside = fs.readdirSync(builtinLayout(busy).root).filter((n) => n.startsWith('home.replaced-'))
    expect(aside).toHaveLength(1)
    expect(fs.readFileSync(join(builtinLayout(busy).root, aside[0], 'mine.txt'), 'utf8')).toBe('keep')

    const fresh = tempUserData('Fresh')
    const t = side(fresh)
    await t.s.restore(dir)
    expect(await fakeCounters(fresh)()).toEqual(await fakeCounters(src)())
    expect(fs.readFileSync(join(fresh, 'prefs.json'), 'utf8')).toBe(fs.readFileSync(join(src, 'prefs.json'), 'utf8'))
    expect(fs.existsSync(join(fresh, 'tokens.bin'))).toBe(false) // sealed, machine-local
    expect(t.engine.calls.some((c) => c.startsWith('cli import --force'))).toBe(true)
  })

  it('restore refuses a corrupted backup before touching anything', async () => {
    const src = tempUserData('Src')
    seedUserData(src)
    const a = side(src).s
    const dir = await a.scratch('m')
    await a.backup(dir)
    const zip = join(dir, 'hermes.zip')
    const b = fs.readFileSync(zip)
    b[b.length - 1] ^= 1
    fs.writeFileSync(zip, b)
    const fresh = tempUserData('Fresh')
    expect(await codeOfAsync(side(fresh).s.restore(dir))).toBe('homebase.transferCorrupt')
    expect(fs.existsSync(builtinLayout(fresh).home)).toBe(false)
  })

  it('I3/I6: undoRestore brings back the target\'s own home, Hindsight data and brain files', async () => {
    const src = tempUserData('Src')
    seedUserData(src)
    const a = side(src).s
    const dir = await a.scratch('m')
    await a.backup(dir)
    // The target: a guest with its own (different) home, pg0 data and brain files.
    const tgt = tempUserData('Target')
    const L = builtinLayout(tgt)
    fs.mkdirSync(L.home, { recursive: true })
    fs.writeFileSync(join(L.home, 'mine.txt'), 'keep')
    fs.mkdirSync(L.hindsightPg0, { recursive: true })
    fs.writeFileSync(join(L.hindsightPg0, 'data.json'), JSON.stringify({ banks: { mine: 1 } }))
    fs.writeFileSync(join(tgt, 'prefs.json'), 'TARGET-PREFS')
    const before = { pg: fs.readFileSync(join(L.hindsightPg0, 'data.json'), 'utf8') }
    const t = side(tgt)
    await t.s.restore(dir, { overwrite: true })
    expect(t.pg.calls).toEqual(['dump 5544 hindsight', 'restore 5544 hindsight']) // the own data dumped first
    expect(t.brain.setReadOnly).toHaveBeenCalledWith(true)
    expect(t.engine.calls).toContain('start no-gateway')
    expect(fs.readFileSync(join(tgt, 'prefs.json'), 'utf8')).not.toBe('TARGET-PREFS')
    await t.s.undoRestore(dir)
    expect(fs.readFileSync(join(L.hindsightPg0, 'data.json'), 'utf8')).toBe(before.pg)
    expect(fs.readFileSync(join(tgt, 'prefs.json'), 'utf8')).toBe('TARGET-PREFS')
    expect(fs.readFileSync(join(L.home, 'mine.txt'), 'utf8')).toBe('keep')
    expect(fs.readdirSync(L.root).filter((n) => n.startsWith('home.rolledback-'))).toHaveLength(1)
    expect(t.engine.running()).toBe(false)
    expect(t.brain.setReadOnly).toHaveBeenLastCalledWith(false)
    // Twice is a no-op.
    await t.s.undoRestore(dir)
    expect(fs.readFileSync(join(L.home, 'mine.txt'), 'utf8')).toBe('keep')
  })

  it('rollback: when the target\'s pg0 was empty before, the restored database goes aside and pg0 is empty again', async () => {
    const src = tempUserData('Src')
    seedUserData(src)
    const a = side(src).s
    const dir = await a.scratch('m')
    await a.backup(dir)
    const tgt = tempUserData('Fresh')
    const L = builtinLayout(tgt)
    const t = side(tgt)
    await t.s.restore(dir)
    expect(fs.existsSync(join(L.hindsightPg0, 'data.json'))).toBe(true)
    expect(t.pg.calls).toEqual(['restore 5544 hindsight']) // nothing to dump first
    await t.s.undoRestore(dir)
    expect(fs.existsSync(L.hindsightPg0)).toBe(false)
    const aside = fs.readdirSync(join(L.hindsightPg0, '..')).filter((n) => n.startsWith('pg0.rolledback-'))
    expect(aside).toHaveLength(1)
    expect(fs.existsSync(join(L.hindsightPg0, '..', aside[0], 'data.json'))).toBe(true) // aside, never deleted
  })

  it('scratch dirs are owner-only (bot tokens pass through them)', async () => {
    const ud = tempUserData()
    seedUserData(ud)
    const dir = await side(ud).s.scratch('m')
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700)
  })

  it('trial counts and probes without the gateway; a failed probe is named', async () => {
    const ud = tempUserData()
    seedUserData(ud)
    const t = side(ud)
    expect(await t.s.trial()).toMatchObject({ skills: 3 })
    expect(t.engine.running()).toBe(true)
    expect(t.engine.calls).toEqual(['start no-gateway'])
    await t.s.stopTrial()
    expect(t.engine.running()).toBe(false)
    t.probes.hindsight.mockResolvedValueOnce(false)
    let err: unknown
    await t.s.trial().catch((e) => (err = e))
    expect(decodeError(err)).toEqual({ code: 'homebase.probeFailed', params: { name: 'hindsight' } })
  })

  it('rest moves the home aside, never deletes', async () => {
    const ud = tempUserData()
    seedUserData(ud)
    const layout = builtinLayout(ud)
    const before = snapshotTree(layout.home)
    const s = side(ud).s
    // Only after the switch made this machine a guest.
    expect(await codeOfAsync(s.rest('1700000000000'))).toBe('homebase.restNotVerified')
    writeHomeState(join(ud, 'homebase'), STATE({ generation: 4 }))
    const p = await s.rest('1700000000000')
    expect(p).toBe(`${layout.home}.resting-1700000000000`)
    expect(fs.existsSync(layout.home)).toBe(false)
    const after = snapshotTree(p)
    delete after['.hermesapp-resting.json']
    expect(after).toEqual(before)
    expect(fs.existsSync(`${layout.hindsightPg0}.resting-1700000000000`)).toBe(true)
    expect(JSON.parse(fs.readFileSync(join(p, '.hermesapp-resting.json'), 'utf8'))).toMatchObject({ stamp: '1700000000000', generation: 4, at: 1_700_000_000_000 })
    expect(await codeOfAsync(s.rest('../x'))).toBe('engine.pathOutside')
  })

  it('deleting a resting home needs an explicit confirm and a verified copy elsewhere', async () => {
    const ud = tempUserData()
    seedUserData(ud)
    const s = side(ud).s
    writeHomeState(join(ud, 'homebase'), STATE({ generation: 4 }))
    const p = await s.rest('1700000000000')
    expect(await codeOfAsync(s.deleteResting({ path: p, confirm: false }))).toBe('homebase.confirmRequired')
    expect(await codeOfAsync(s.deleteResting({ path: engineHome, confirm: true }))).toBe('engine.pathOutside')
    expect(await codeOfAsync(s.deleteResting({ path: builtinLayout(ud).root, confirm: true }))).toBe('engine.pathOutside')
    // The home came back here (or a conflict): the resting copy is not provably superseded, so it stays.
    writeHomeState(join(ud, 'homebase'), STATE({ generation: 5, home: machineId(ud) }))
    expect(await codeOfAsync(s.deleteResting({ path: p, confirm: true }))).toBe('homebase.restNotVerified')
    expect(fs.existsSync(p)).toBe(true)
    writeHomeState(join(ud, 'homebase'), STATE({ generation: 4 }))
    await s.deleteResting({ path: p, confirm: true })
    expect(fs.existsSync(p)).toBe(false)
    expect(fs.existsSync(`${builtinLayout(ud).hindsightPg0}.resting-1700000000000`)).toBe(false)
    expect(readHomeState(join(ud, 'homebase'))?.generation).toBe(4)
  })

  it('pending, commit, discard and state go to the homebase files', async () => {
    const ud = tempUserData()
    const s = side(ud).s
    await s.writePending(STATE({ generation: 1, home: machineId(ud) }))
    expect(await s.commitPending()).toMatchObject({ generation: 1 })
    await s.writePending(STATE({ generation: 2 }))
    await s.discardPending()
    await s.writeState(STATE({ generation: 7 }))
    expect(readHomeState(join(ud, 'homebase'))?.generation).toBe(7)
  })

  it('go-live and go-guest', async () => {
    const ud = tempUserData()
    seedUserData(ud)
    const t = side(ud)
    await t.s.goLive()
    expect(t.engine.running()).toBe(true)
    expect(t.brain.startTimers).toHaveBeenCalled()
    await t.s.goGuest()
    expect(t.engine.running()).toBe(false)
    expect(t.brain.stopTimers).toHaveBeenCalled()
  })

  it('restingDue after 30 days', () => {
    const day = 86_400_000
    expect(RESTING_DAYS).toBe(30)
    expect(restingDue(0, 29 * day)).toBe(false)
    expect(restingDue(0, 30 * day)).toBe(true)
  })
})

describe('findResting', () => {
  it('lists our resting homes with their time, ignoring dirs without a marker', async () => {
    isolateHome()
    const ud = tempUserData()
    seedUserData(ud)
    fs.mkdirSync(join(builtinLayout(ud).root, 'home.resting-foreign'))
    writeHomeState(join(ud, 'homebase'), { homeId: 'h', generation: 2, home: 'elsewhere', since: 1, peers: [] })
    const engine = fakeBuiltinEngine(ud)
    const s = localSide({ engine, userData: ud, brain: { stopTimers: () => undefined, startTimers: () => undefined, setReadOnly: () => undefined }, pg: fakePg(builtinLayout(ud)), pgConn: () => ({ port: 1, db: 'd' }), tar: nodeExec(), counters: fakeCounters(ud), probes: { chat: async () => true, hindsight: async () => true }, now: () => 42 })
    const p = await s.rest('7')
    const { findResting } = await import('./local-side')
    expect(findResting(ud)).toEqual([{ path: p, at: 42 }])
    expect(findResting(tempUserData('Empty'))).toEqual([])
  })
})
