// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { snapshotTree } from '../../main/engine/fixtures'
import type { HomeState } from '../../shared/homebase'
import { machineId } from './machine-id'
import { computeStartPlan, reconcileWithPeer, startPlan, TODAY } from './start-plan'
import { isHomeHere, readHomeState, readLastGood, readPending, resetCorruptToSelf, writeHomeState, writePending } from './state'

const dirs: string[] = []
function userData(): string {
  const d = fs.mkdtempSync(join(os.tmpdir(), 'start-plan-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

const SELF = 'mac-self'
const OTHER = 'vps-other'
const state = (o: Partial<HomeState> = {}): HomeState => ({ homeId: 'h-1', generation: 2, home: SELF, since: 1, peers: [], ...o })
const none = { state: null, corrupt: false }
const ALL = { engine: true, background: true, push: true, guestUi: false, conflict: false }
const NOTHING = { engine: false, background: false, push: false, guestUi: false, conflict: false }

describe('startPlan', () => {
  it("today's plan runs engine, timers and push", () => {
    expect(TODAY).toEqual(ALL)
  })

  it('external ignores homebase', () => {
    expect(startPlan({ mode: 'external', detail: none, selfId: SELF })).toEqual(ALL)
    expect(startPlan({ mode: 'external', detail: { state: state({ home: OTHER }), corrupt: false }, selfId: SELF })).toEqual(ALL)
    expect(startPlan({ mode: 'external', detail: { state: null, corrupt: true }, selfId: SELF })).toEqual(ALL)
  })

  it('builtin without file runs everything', () => {
    expect(startPlan({ mode: 'builtin', detail: none, selfId: SELF })).toEqual(ALL)
    expect(startPlan({ mode: 'builtin', detail: { state: state(), corrupt: false }, selfId: SELF })).toEqual(ALL)
  })

  it('guest runs nothing but the guest UI', () => {
    expect(startPlan({ mode: 'builtin', detail: { state: state({ home: OTHER }), corrupt: false }, selfId: SELF })).toEqual({ ...NOTHING, guestUi: true })
    // A guest server has no window: it only serves home.json and accepts the move.
    expect(startPlan({ mode: 'builtin', detail: { state: state({ home: OTHER }), corrupt: false }, selfId: SELF, kind: 'server' })).toEqual(NOTHING)
  })

  it('conflict starts nothing (a corrupt home.json counts as conflict)', () => {
    expect(startPlan({ mode: 'builtin', detail: { state: null, corrupt: true }, selfId: SELF })).toEqual({ ...NOTHING, conflict: true })
  })
})

describe('computeStartPlan (the Mac start gate)', () => {
  it('is a no-op for a Mac-only user: today\'s plan and nothing written to userData', () => {
    const ud = userData()
    fs.writeFileSync(join(ud, 'prefs.json'), '{}')
    const before = snapshotTree(ud)
    const onState = vi.fn()
    expect(computeStartPlan({ mode: 'builtin', userData: ud, onState })).toEqual(ALL)
    expect(snapshotTree(ud)).toEqual(before) // no machine-id, no homebase dir
    expect(onState).not.toHaveBeenCalled() // no further homebase checks either
  })

  it("is a no-op for the existing owner (external): today's plan, homebase is not even read", () => {
    const ud = userData()
    fs.mkdirSync(join(ud, 'homebase'))
    // Even a corrupt home.json changes nothing in external mode.
    fs.writeFileSync(join(ud, 'homebase', 'home.json'), '{corrupt')
    const before = snapshotTree(ud)
    const read = () => {
      throw new Error('external mode must not read homebase')
    }
    expect(computeStartPlan({ mode: 'external', userData: ud, read })).toEqual(ALL)
    expect(computeStartPlan({ mode: 'external', userData: ud })).toEqual(ALL)
    expect(snapshotTree(ud)).toEqual(before)
  })

  it('a builtin guest gets the guest plan', () => {
    const ud = userData()
    const self = machineId(ud)
    writeHomeState(join(ud, 'homebase'), state({ home: OTHER }))
    const onState = vi.fn()
    expect(computeStartPlan({ mode: 'builtin', userData: ud, onState })).toEqual({ ...NOTHING, guestUi: true })
    expect(onState).toHaveBeenCalledWith(state({ home: OTHER }))
    expect(computeStartPlan({ mode: 'builtin', userData: ud })).not.toEqual(ALL)
    writeHomeState(join(ud, 'homebase'), state({ home: self }))
    expect(computeStartPlan({ mode: 'builtin', userData: ud })).toEqual(ALL)
  })

  it('a corrupt home.json is a conflict', () => {
    const ud = userData()
    fs.mkdirSync(join(ud, 'homebase'))
    fs.writeFileSync(join(ud, 'homebase', 'home.json'), '{corrupt')
    expect(computeStartPlan({ mode: 'builtin', userData: ud })).toEqual({ ...NOTHING, conflict: true })
  })

  it('drops a stale pending switch file at start, keeps a newer one', () => {
    const ud = userData()
    const dir = join(ud, 'homebase')
    writeHomeState(dir, state({ generation: 5, home: machineId(ud) }))
    writePending(dir, state({ generation: 5, home: OTHER }))
    computeStartPlan({ mode: 'builtin', userData: ud })
    expect(readPending(dir)).toBeNull()
    writePending(dir, state({ generation: 6, home: OTHER }))
    computeStartPlan({ mode: 'builtin', userData: ud })
    expect(readPending(dir)?.generation).toBe(6)
  })
})

describe('C1: a fresh VPS and a half-done switch', () => {
  it('a VPS without home.json is a guest (not today\'s home); a lone pending file there is a conflict', () => {
    const ud = userData()
    expect(computeStartPlan({ mode: 'builtin', userData: ud, kind: 'server', freshIsGuest: true })).toEqual(NOTHING)
    writePending(join(ud, 'homebase'), state({ generation: 1, home: OTHER }))
    expect(computeStartPlan({ mode: 'builtin', userData: ud, kind: 'server', freshIsGuest: true })).toEqual({ ...NOTHING, conflict: true })
  })

  it('a newer pending switch with nobody to confirm it is a conflict', () => {
    const ud = userData()
    const dir = join(ud, 'homebase')
    writeHomeState(dir, state({ generation: 3, home: machineId(ud) }))
    writePending(dir, state({ generation: 4, home: OTHER }))
    expect(computeStartPlan({ mode: 'builtin', userData: ud })).toEqual({ ...NOTHING, conflict: true })
  })

  it('isHomeHere: only a committed home.json naming this machine, with no newer pending', () => {
    const ud = userData()
    const dir = join(ud, 'homebase')
    expect(isHomeHere(dir, 'x')).toBe(false)
    const self = machineId(ud)
    writeHomeState(dir, state({ home: self }))
    expect(isHomeHere(dir, self)).toBe(true)
    expect(isHomeHere(dir, null)).toBe(false)
    writePending(dir, state({ generation: 3, home: OTHER }))
    expect(isHomeHere(dir, self)).toBe(false)
  })
})

describe('reconcileWithPeer (C1)', () => {
  const peers = [
    { id: 'p', kind: 'vps' as const, name: 'v', tailnetName: 'v.ts.net', url: 'https://v.ts.net' }
  ]
  function setup(local: Partial<HomeState>, pending?: Partial<HomeState>) {
    const ud = userData()
    const self = machineId(ud)
    const dir = join(ud, 'homebase')
    writeHomeState(dir, state({ peers, ...local, home: local.home === 'SELF' ? self : (local.home ?? self) }))
    if (pending) writePending(dir, state({ peers, ...pending, home: pending.home === 'SELF' ? self : (pending.home ?? self) }))
    return { ud, self, dir }
  }

  it('the target committed and the link dropped (source reclaimed at gen+2): the stale home is told to stand down', async () => {
    // This Mac reclaimed (gen 4, home Mac); the VPS committed gen 3 (home VPS) and still thinks it is home.
    const { ud, self, dir } = setup({ generation: 4, home: 'SELF' })
    const converge = vi.fn(async () => undefined)
    const r = await reconcileWithPeer({ userData: ud, askPeer: async () => ({ state: state({ peers, generation: 3, home: 'p' }) }), converge })
    expect(r.conflict).toBe(false)
    expect(converge).toHaveBeenCalledWith(expect.objectContaining({ generation: 4, home: self }))
    expect(computeStartPlan({ mode: 'builtin', userData: ud })).toEqual(ALL)
    expect(readHomeState(dir)?.home).toBe(self)
  })

  it('equal generations naming two homes: conflict', async () => {
    const { ud } = setup({ generation: 3, home: 'SELF' })
    expect((await reconcileWithPeer({ userData: ud, askPeer: async () => ({ state: state({ peers, generation: 3, home: 'p' }) }) })).conflict).toBe(true)
  })

  it('a newer state on the other machine is adopted here', async () => {
    const { ud, dir } = setup({ generation: 3, home: 'SELF' })
    expect((await reconcileWithPeer({ userData: ud, askPeer: async () => ({ state: state({ peers, generation: 5, home: 'p' }) }) })).conflict).toBe(false)
    expect(readHomeState(dir)).toMatchObject({ generation: 5, home: 'p' })
    expect(computeStartPlan({ mode: 'builtin', userData: ud })).toEqual({ ...NOTHING, guestUi: true })
  })

  it('a pending switch with the peer unreachable stays a conflict; askPeer throwing counts as unreachable', async () => {
    const { ud, dir } = setup({ generation: 3, home: 'p' }, { generation: 4, home: 'SELF' })
    expect((await reconcileWithPeer({ userData: ud, askPeer: async () => 'unreachable' })).conflict).toBe(true)
    expect((await reconcileWithPeer({ userData: ud, askPeer: async () => { throw new Error('down') } })).conflict).toBe(true)
    expect(readPending(dir)?.generation).toBe(4)
  })

  it('an unreachable peer without a pending switch keeps the local role', async () => {
    const { ud } = setup({ generation: 3, home: 'SELF' })
    expect((await reconcileWithPeer({ userData: ud, askPeer: async () => 'unreachable' })).conflict).toBe(false)
  })

  it('the source already wrote the pending state: it is committed here; otherwise it is dropped', async () => {
    const a = setup({ generation: 3, home: 'p' }, { generation: 4, home: 'SELF' })
    await reconcileWithPeer({ userData: a.ud, askPeer: async () => ({ state: state({ peers, generation: 4, home: a.self }) }) })
    expect(readHomeState(a.dir)).toMatchObject({ generation: 4, home: a.self })
    expect(readPending(a.dir)).toBeNull()

    const b = setup({ generation: 3, home: 'p' }, { generation: 4, home: 'SELF' })
    await reconcileWithPeer({ userData: b.ud, askPeer: async () => ({ state: state({ peers, generation: 3, home: 'p' }) }) })
    expect(readHomeState(b.dir)).toMatchObject({ generation: 3, home: 'p' })
    expect(readPending(b.dir)).toBeNull()
  })

  it('a peer with no home.json yet (an old install) is told the state', async () => {
    const { ud } = setup({ generation: 1, home: 'SELF' })
    const converge = vi.fn(async () => undefined)
    await reconcileWithPeer({ userData: ud, askPeer: async () => ({ state: null }), converge })
    expect(converge).toHaveBeenCalledTimes(1)
  })

  it('without a home.json nothing is asked', async () => {
    const ud = userData()
    const askPeer = vi.fn()
    expect(await reconcileWithPeer({ userData: ud, askPeer })).toEqual({ conflict: false })
    expect(askPeer).not.toHaveBeenCalled()
    expect(fs.existsSync(join(ud, 'homebase'))).toBe(false)
  })
})

describe('I7: a corrupt home.json', () => {
  it('reset keeps the corrupt file, and makes this machine home one generation above the last good state', () => {
    const ud = userData()
    const dir = join(ud, 'homebase')
    const self = machineId(ud)
    writeHomeState(dir, state({ generation: 7, home: OTHER }))
    expect(readLastGood(dir)?.generation).toBe(7)
    fs.writeFileSync(join(dir, 'home.json'), '{corrupt')
    const next = resetCorruptToSelf(dir, self, 1234, () => state({ generation: 1, home: self }))
    expect(next).toMatchObject({ generation: 8, home: self })
    expect(fs.readFileSync(join(dir, 'home.corrupt-1234.json'), 'utf8')).toBe('{corrupt')
    expect(computeStartPlan({ mode: 'builtin', userData: ud })).toEqual(ALL)
  })
})

describe('shared mode (spec 2026-12-12 §11)', () => {
  const shared = (o: Partial<HomeState> = {}): HomeState => state({ schema: 2, mode: 'shared', home: OTHER, ...o })

  it('runs everything on both kinds, whoever home.json names', () => {
    expect(startPlan({ mode: 'builtin', detail: { state: shared(), corrupt: false }, selfId: SELF })).toEqual(ALL)
    expect(startPlan({ mode: 'builtin', detail: { state: shared(), corrupt: false }, selfId: SELF, kind: 'server' })).toEqual(ALL)
    // A leftover pending file of an old move does not stop a shared machine.
    expect(startPlan({ mode: 'builtin', detail: { state: shared(), corrupt: false }, selfId: SELF, pendingSwitch: true })).toEqual(ALL)
  })

  it('a v1 file (no mode) still follows the one-home rule', () => {
    expect(startPlan({ mode: 'builtin', detail: { state: state({ home: OTHER }), corrupt: false }, selfId: SELF, kind: 'server' })).toEqual(NOTHING)
  })

  it('the VPS units start at boot in shared mode (is-home is true), and a fresh VPS still waits', () => {
    const ud = userData()
    const dir = join(ud, 'homebase')
    expect(isHomeHere(dir, machineId(ud))).toBe(false)
    writeHomeState(dir, shared())
    expect(isHomeHere(dir, machineId(ud))).toBe(true)
    expect(computeStartPlan({ mode: 'builtin', userData: ud, kind: 'server', freshIsGuest: true })).toEqual(ALL)
  })

  it('reconcileWithPeer asks nothing and writes nothing in shared mode', async () => {
    const ud = userData()
    const dir = join(ud, 'homebase')
    writeHomeState(dir, shared({ peers: [{ id: OTHER, kind: 'vps', name: 'v', tailnetName: 'v.ts.net', url: 'https://v.ts.net' }] }))
    const askPeer = vi.fn()
    expect(await reconcileWithPeer({ userData: ud, askPeer })).toEqual({ conflict: false })
    expect(askPeer).not.toHaveBeenCalled()
    expect(readHomeState(dir)?.mode).toBe('shared')
  })
})
