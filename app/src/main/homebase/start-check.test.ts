// @vitest-environment node
import fs from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { raiseHomebaseItem, HOMEBASE_ITEM_KEY } from '../../core/homebase/items'
import { machineId } from '../../core/homebase/machine-id'
import { readHomeState, writeHomeState, writePending } from '../../core/homebase/state'
import { computeStartPlan } from '../../core/homebase/start-plan'
import { fileJournal } from '../../core/move/journal-file'
import { fakeBuiltinEngine } from '../../core/move/test-support'
import type { SshTransport } from '../../core/ssh/transport'
import type { HomeState } from '../../shared/homebase'
import { isolateHome, tempUserData } from '../engine/fixtures'
import { InboxStore } from '../inbox/store'
import { StateFile } from '../state-file'
import { homebaseStartCheck, START_CHECK_MS } from './wiring'

vi.mock('web-push', () => ({ default: { sendNotification: vi.fn() } }))

const VPS = '0b3c6f2e-1d2a-4f5b-8c9d-0e1f2a3b4c5d'

/** A VPS that accepts the connection and then never answers. */
function stalled(): SshTransport & { calls: { timeoutMs?: number }[] } {
  const calls: { timeoutMs?: number }[] = []
  return {
    calls,
    run: (_t, _a, _s, o) => (calls.push({ timeoutMs: o?.timeoutMs }), new Promise(() => undefined)),
    push: () => new Promise(() => undefined),
    pull: () => new Promise(() => undefined)
  }
}

describe('homebaseStartCheck with a stalled VPS (re-review I2)', () => {
  let ud: string
  let state: HomeState
  beforeEach(() => {
    isolateHome()
    ud = tempUserData()
    const self = machineId(ud)
    state = { homeId: 'h-1', generation: 3, home: self, since: 1, peers: [{ id: VPS, kind: 'vps', name: 'v', tailnetName: 'v.ts.net', url: 'https://v.ts.net' }] }
    writeHomeState(join(ud, 'homebase'), state)
    new StateFile(join(ud, 'homebase', 'vps.json')).write({ peerId: VPS, host: 'v.ts.net', user: 'root', keyFile: '/k' })
  })

  it('gives up at the deadline, bounds every ssh call by what is left, and writes nothing late', async () => {
    const ssh = stalled()
    const t0 = Date.now()
    const r = await homebaseStartCheck({ userData: ud, engine: fakeBuiltinEngine(ud), ssh, deadlineMs: 150 })
    expect(Date.now() - t0).toBeLessThan(1000)
    expect(r).toEqual({ conflict: false, timedOut: true })
    expect(ssh.calls.length).toBeGreaterThan(0)
    for (const c of ssh.calls) expect(c.timeoutMs).toBeLessThanOrEqual(150)
    expect(START_CHECK_MS).toBe(20_000)
    // The local state decides: this Mac is the home and starts as one.
    expect(computeStartPlan({ mode: 'builtin', userData: ud }).engine).toBe(true)
    expect(readHomeState(join(ud, 'homebase'))).toEqual(state)
    // The notice the app shows.
    const inbox = new InboxStore(new StateFile(join(ud, 'state.json')))
    raiseHomebaseItem(inbox, 'peerUnchecked')
    expect(inbox.items().map((i) => i.key)).toContain(HOMEBASE_ITEM_KEY.peerUnchecked)
  })

  it('a pending switch or a journal past the switch starts in conflict mode', async () => {
    writePending(join(ud, 'homebase'), { ...state, generation: 4, home: VPS })
    await homebaseStartCheck({ userData: ud, engine: fakeBuiltinEngine(ud), ssh: stalled(), deadlineMs: 100 })
    expect(computeStartPlan({ mode: 'builtin', userData: ud }).conflict).toBe(true)
    fs.rmSync(join(ud, 'homebase', 'home.pending.json'))
    fileJournal(ud, { to: VPS, localRole: 'source' }).save({ stamp: '1', step: 'switch', paused: true, restoreStarted: true, remoteDir: '/x/move-1', sourceWrote: true, next: { ...state, generation: 4, home: VPS }, sourceId: state.home })
    expect(await homebaseStartCheck({ userData: ud, engine: fakeBuiltinEngine(ud), ssh: stalled(), deadlineMs: 100 })).toEqual({ conflict: true, timedOut: true })
  })
})
