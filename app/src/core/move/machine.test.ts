// @vitest-environment node
import { describe, expect, it } from 'vitest'
import type { HomeState, Role } from '../../shared/homebase'
import { LocalizedError } from '../../shared/i18n/errors'
import { MOVE_STEPS, type MoveProgress, type MoveStep, type StepState } from '../../shared/move'
import type { Manifest } from './manifest'
import { recoverMove, runMove, type MoveJournal, type MoveSide, type SideInfo, type Transfer } from './machine'

const COUNTS = { skills: 3, profiles: 2 }

type Fail = Partial<Record<string, Error>>

/** An in-memory side that records its calls; `fail[method]` makes that method throw. */
function fakeSide(id: string, o: { role?: Role; state?: HomeState | null; packId?: string; empty?: boolean; freeBytes?: number; counts?: Record<string, number>; fail?: Fail; hangPause?: boolean } = {}) {
  const calls: string[] = []
  let state: HomeState | null = o.state ?? null
  let pending: HomeState | null = null
  const fail = o.fail ?? {}
  const step = async (name: string) => {
    calls.push(name)
    if (fail[name]) throw fail[name]
  }
  const side: MoveSide = {
    info: async (): Promise<SideInfo> => {
      await step('info')
      return { id, packId: o.packId ?? 'pack-1', role: o.role ?? 'home', empty: o.empty ?? true, freeBytes: o.freeBytes ?? 1e12, estimateBytes: 1000, state }
    },
    scratch: async (name) => (await step('scratch'), `/${id}/move/${name}`),
    pause: async () => {
      await step('pause')
      if (o.hangPause) await new Promise(() => undefined)
    },
    resume: () => step('resume'),
    backup: async (dir): Promise<Manifest> => {
      await step(`backup ${dir}`)
      return { version: 1, homeId: 'h', packId: 'pack-1', createdAt: 1, files: [{ name: 'hermes.zip', sha256: 'x', bytes: 1 }], counts: COUNTS }
    },
    verifyFiles: async (dir) => (await step(`verifyFiles ${dir}`), []),
    restore: (dir) => step(`restore ${dir}`),
    undoRestore: (dir) => step(`undoRestore ${dir}`),
    trial: async () => (await step('trial'), o.counts ?? COUNTS),
    stopTrial: () => step('stopTrial'),
    writePending: async (s) => {
      await step(`writePending ${s.generation} ${s.home}`)
      pending = s
    },
    commitPending: async () => {
      await step('commitPending')
      state = pending!
      pending = null
      return state
    },
    discardPending: async () => {
      await step('discardPending')
      pending = null
    },
    writeState: async (s) => {
      await step(`writeState ${s.generation} ${s.home}`)
      state = s
    },
    goLive: () => step('goLive'),
    goGuest: () => step('goGuest'),
    rest: async (stamp) => (await step(`rest ${stamp}`), `/${id}/engine/home.resting-${stamp}`)
  }
  return { side, calls, state: () => state, pending: () => pending }
}

function transfer(o: { fail?: boolean } = {}): Transfer & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    send: async (dir, t) => {
      calls.push(`send ${dir}`)
      if (o.fail) throw new Error('link down')
      return `${dir}@${(await t.to.info()).id}`
    }
  }
}

async function move(source: ReturnType<typeof fakeSide>, target: ReturnType<typeof fakeSide>, o: { t?: Transfer; allowOverwrite?: boolean; pauseWaitMs?: number } = {}) {
  const progress: MoveProgress[] = []
  const result = await runMove({
    source: source.side,
    target: target.side,
    transfer: o.t ?? transfer(),
    allowOverwrite: o.allowOverwrite ?? false,
    onProgress: (p) => progress.push(structuredClone(p)),
    now: () => 1_700_000_000_000,
    pauseWaitMs: o.pauseWaitMs
  })
  return { result, progress, last: progress[progress.length - 1] }
}

const base: HomeState = { homeId: 'home-1', generation: 4, home: 'mac', since: 1, peers: [] }
const states = (p: MoveProgress) => MOVE_STEPS.map((s) => p.steps[s])

describe('runMove', () => {
  it('happy path order', async () => {
    const src = fakeSide('mac', { state: base })
    const tgt = fakeSide('vps', { role: 'guest', state: base })
    const { result, last } = await move(src, tgt)
    expect(result).toBe('moved')
    expect(states(last)).toEqual(MOVE_STEPS.map(() => 'done'))
    expect(last.error).toBeNull()
    expect(src.calls.filter((c) => c !== 'info')).toEqual([
      'pause',
      'scratch',
      'backup /mac/move/move-1700000000000',
      'writeState 5 vps',
      'goGuest',
      'rest 1700000000000'
    ])
    expect(tgt.calls.filter((c) => c !== 'info')).toEqual([
      'verifyFiles /mac/move/move-1700000000000@vps',
      'restore /mac/move/move-1700000000000@vps',
      'trial',
      'stopTrial',
      'writePending 5 vps',
      'commitPending',
      'goLive'
    ])
    // The target commits before it goes live, and the source writes its state before the target commits.
    expect(tgt.state()).toMatchObject({ homeId: 'home-1', generation: 5, home: 'vps' })
    expect(src.state()).toMatchObject({ generation: 5, home: 'vps' })
  })

  it('a first move (no home.json yet) creates the homeId and generation 1', async () => {
    const src = fakeSide('mac')
    const tgt = fakeSide('vps')
    expect((await move(src, tgt)).result).toBe('moved')
    expect(tgt.state()).toMatchObject({ generation: 1, home: 'vps' })
    expect(tgt.state()!.homeId).toMatch(/^[0-9a-f-]{36}$/)
    expect(src.state()!.homeId).toBe(tgt.state()!.homeId)
  })

  it('pack mismatch stops at prepare and resumes nothing', async () => {
    const src = fakeSide('mac', { state: base })
    const tgt = fakeSide('vps', { packId: 'pack-2' })
    const { result, last } = await move(src, tgt)
    expect(result).toBe('rolledBack')
    expect(last.error).toBe('homebase.packMismatch')
    expect(last.steps.prepare).toBe('failed')
    expect(states(last).slice(1)).toEqual(MOVE_STEPS.slice(1).map(() => 'rolledBack'))
    expect(src.calls).toEqual(['info']) // nothing was paused, so nothing resumes
  })

  it('prepare refuses a target without space, a non-empty target and a source that is not home', async () => {
    expect((await move(fakeSide('mac'), fakeSide('vps', { freeBytes: 2999 }))).last.error).toBe('homebase.noSpace')
    expect((await move(fakeSide('mac'), fakeSide('vps', { empty: false }))).last.error).toBe('homebase.targetNotEmpty')
    expect((await move(fakeSide('mac'), fakeSide('vps', { empty: false }), { allowOverwrite: true })).result).toBe('moved')
    expect((await move(fakeSide('mac', { role: 'guest' }), fakeSide('vps'))).last.error).toBe('homebase.sourceNotHome')
    expect((await move(fakeSide('mac', { state: base }), fakeSide('vps', { state: { ...base, home: 'vps' } }))).last.error).toBe('homebase.targetIsHome')
  })

  const failures: [MoveStep, (o: { src: Fail; tgt: Fail }) => void, (() => Transfer) | undefined][] = [
    ['pause', (f) => (f.src.pause = new Error('x')), undefined],
    ['backup', (f) => (f.src['backup /mac/move/move-1700000000000'] = new Error('x')), undefined],
    ['transfer', () => undefined, () => transfer({ fail: true })],
    ['restore', (f) => (f.tgt['restore /mac/move/move-1700000000000@vps'] = new Error('x')), undefined],
    ['verify', (f) => (f.tgt.trial = new Error('x')), undefined]
  ]
  for (const [stepName, arrange, t] of failures) {
    it(`failure at ${stepName} resumes the source and leaves the target guest`, async () => {
      const f = { src: {} as Fail, tgt: {} as Fail }
      arrange(f)
      const src = fakeSide('mac', { state: base, fail: f.src })
      const tgt = fakeSide('vps', { role: 'guest', state: base, fail: f.tgt })
      const { result, last } = await move(src, tgt, { t: t?.() })
      expect(result).toBe('rolledBack')
      const i = MOVE_STEPS.indexOf(stepName)
      expect(states(last)).toEqual(MOVE_STEPS.map((_, j): StepState => (j < i ? 'done' : j === i ? 'failed' : 'rolledBack')))
      expect(src.calls).toContain('resume')
      expect(src.calls.some((c) => c.startsWith('writeState'))).toBe(false)
      expect(tgt.calls).toEqual(expect.arrayContaining(['stopTrial', 'discardPending']))
      // I3/I6: once the restore began, the target's own files are put back.
      const undone = tgt.calls.includes('undoRestore /mac/move/move-1700000000000@vps')
      expect(undone).toBe(MOVE_STEPS.indexOf(stepName) >= MOVE_STEPS.indexOf('restore'))
      expect(tgt.calls).not.toContain('goLive')
      expect(tgt.state()).toEqual(base) // still a guest of the source
      expect(src.state()).toEqual(base)
    })
  }

  it('I10: every step is journaled and the journal is cleared when the move ends', async () => {
    const saved: { step: string; sourceWrote: boolean }[] = []
    let cleared = 0
    const src = fakeSide('mac', { state: base })
    const tgt = fakeSide('vps', { role: 'guest', state: base })
    const r = await runMove({
      source: src.side,
      target: tgt.side,
      transfer: transfer(),
      allowOverwrite: false,
      onProgress: () => undefined,
      now: () => 1_700_000_000_000,
      journal: { save: (j) => void saved.push({ step: j.step, sourceWrote: j.sourceWrote }), clear: () => void cleared++ }
    })
    expect(r).toBe('moved')
    expect([...new Set(saved.map((s) => s.step))]).toEqual(['prepare', 'pause', 'backup', 'transfer', 'restore', 'verify', 'switch'])
    expect(saved.some((s) => s.sourceWrote)).toBe(true)
    expect(cleared).toBe(1)
  })

  it('a partition during the reclaim keeps the journal (with the reclaim) until the target confirms it', async () => {
    const f: Fail = {}
    const src = fakeSide('mac', { state: base })
    const tgt = fakeSide('vps', { role: 'guest', state: base, fail: f })
    // The link drops right after the target committed: go-live and every later call to the target fail.
    for (const k of ['goLive', 'goGuest', 'discardPending', 'writeState 6 mac', 'undoRestore /mac/move/move-1700000000000@vps']) f[k] = new Error('link down')
    let journal: MoveJournal | null = null
    let cleared = 0
    const r = await runMove({
      source: src.side,
      target: tgt.side,
      transfer: transfer(),
      allowOverwrite: false,
      onProgress: () => undefined,
      now: () => 1_700_000_000_000,
      journal: { save: (j) => void (journal = j), clear: () => void cleared++ }
    })
    expect(r).toBe('rolledBack')
    expect(cleared).toBe(0)
    expect(journal!.reclaim).toMatchObject({ generation: 6, home: 'mac' })
    expect(src.state()).toMatchObject({ generation: 6, home: 'mac' })
    expect(tgt.state()).toMatchObject({ generation: 5, home: 'vps' }) // still thinks it is home
    expect(src.calls).toContain('resume')
    // Still partitioned at the next start: stuck (the journal stays, the gate reports a conflict).
    expect(await recoverMove(journal!, { source: src.side, target: tgt.side })).toBe('stuck')
    // The link is back: the target learns the reclaim and gives back what it restored.
    for (const k of Object.keys(f)) delete f[k]
    expect(await recoverMove(journal!, { source: src.side, target: tgt.side })).toBe('rolledBack')
    expect(tgt.state()).toMatchObject({ generation: 6, home: 'mac' })
    expect(tgt.calls).toContain('undoRestore /mac/move/move-1700000000000@vps')
    expect(tgt.calls.filter((c) => c === 'goLive')).toHaveLength(1) // never live again
  })

  it('a pause that does not finish in time fails with pauseTimeout', async () => {
    const src = fakeSide('mac', { state: base, hangPause: true })
    const { result, last } = await move(src, fakeSide('vps'), { pauseWaitMs: 20 })
    expect(result).toBe('rolledBack')
    expect(last.error).toBe('homebase.pauseTimeout')
    expect(src.calls).toContain('resume')
  })

  it('a corrupt transfer fails at transfer and names the file', async () => {
    const src = fakeSide('mac', { state: base })
    const tgt = fakeSide('vps', { state: base })
    tgt.side.verifyFiles = async () => ['hermes.zip']
    const { result, last } = await move(src, tgt)
    expect(result).toBe('rolledBack')
    expect(last.steps.transfer).toBe('failed')
    expect(last).toMatchObject({ error: 'homebase.transferCorrupt', errorParams: { name: 'hermes.zip' } })
  })

  it('verify mismatch rolls back and names the counter', async () => {
    const src = fakeSide('mac', { state: base })
    const tgt = fakeSide('vps', { state: base, counts: { skills: 2, profiles: 2 } })
    const { result, last } = await move(src, tgt)
    expect(result).toBe('rolledBack')
    expect(last.steps.verify).toBe('failed')
    expect(last).toMatchObject({ error: 'homebase.verifyMismatch', errorParams: { name: 'skills', expected: '3', actual: '2' } })
    expect(src.calls).toContain('resume')
    expect(tgt.calls).not.toContain('writePending 5 vps')
  })

  it('switch failure after source commit reclaims', async () => {
    for (const failing of ['commitPending', 'goLive']) {
      const src = fakeSide('mac', { state: base })
      const tgt = fakeSide('vps', { state: base, fail: { [failing]: new LocalizedError('homebase.engineCli', { step: 'x' }) } })
      const { result, last } = await move(src, tgt)
      expect(result, failing).toBe('rolledBack')
      expect(last.steps.switch).toBe('failed')
      expect(last.steps.rest).toBe('rolledBack')
      expect(last.error).toBe('homebase.engineCli')
      // The source wrote gen+1 (home = target), then reclaimed with gen+2 (home = source) and resumed.
      expect(src.calls.filter((c) => c.startsWith('writeState'))).toEqual(['writeState 5 vps', 'writeState 6 mac'])
      expect(src.state()).toMatchObject({ generation: 6, home: 'mac' })
      expect(src.calls).toContain('resume')
      expect(src.calls).not.toContain('goGuest')
      expect(tgt.calls).toContain('discardPending')
      expect(tgt.pending()).toBeNull()
    }
  })

  it('a target pending write failure (before the source wrote) is a plain rollback', async () => {
    const src = fakeSide('mac', { state: base })
    const tgt = fakeSide('vps', { state: base, fail: { 'writePending 5 vps': new Error('disk') } })
    const { result, last } = await move(src, tgt)
    expect(result).toBe('rolledBack')
    expect(last.steps.switch).toBe('failed')
    expect(src.state()).toEqual(base)
    expect(src.calls).toContain('resume')
  })

  it('rest failure still reports moved', async () => {
    const src = fakeSide('mac', { state: base, fail: { 'rest 1700000000000': new Error('busy') } })
    const tgt = fakeSide('vps', { state: base })
    const { result, last } = await move(src, tgt)
    expect(result).toBe('moved')
    expect(last.steps.switch).toBe('done')
    expect(last.steps.rest).toBe('failed')
    expect(last.error).toBe('homebase.moveFailed')
    expect(tgt.state()).toMatchObject({ generation: 5, home: 'vps' })
  })

  it('progress is monotonic', async () => {
    const order: Record<StepState, number> = { pending: 0, running: 1, done: 2, failed: 2, rolledBack: 2 }
    for (const run of [
      () => move(fakeSide('mac', { state: base }), fakeSide('vps', { state: base })),
      () => move(fakeSide('mac', { state: base }), fakeSide('vps', { state: base, counts: {} })),
      () => move(fakeSide('mac', { state: base }), fakeSide('vps', { state: base, fail: { goLive: new Error('x') } }))
    ]) {
      const { progress } = await run()
      expect(progress[0].steps.prepare).toBe('running')
      for (let i = 1; i < progress.length; i++) {
        for (const s of MOVE_STEPS) {
          const a = progress[i - 1].steps[s]
          const b = progress[i].steps[s]
          expect(order[b] >= order[a] && (order[a] < 2 || a === b), `${s}: ${a} -> ${b}`).toBe(true)
        }
      }
    }
  })
})
