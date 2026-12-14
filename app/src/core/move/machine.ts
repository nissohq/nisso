import { randomUUID } from 'node:crypto'
import type { HomeState, Role } from '../../shared/homebase'
import { decodeError, LocalizedError } from '../../shared/i18n/errors'
import { MOVE_STEPS, type MoveProgress, type MoveStep } from '../../shared/move'
import { compareCounts, type Manifest } from './manifest'

export interface SideInfo {
  /** The machine id (`machineId`). */
  id: string
  packId: string
  role: Role
  /** No engine home yet (a fresh target). */
  empty: boolean
  freeBytes: number
  /** engine/home + the pg0 dir + the brain files. */
  estimateBytes: number
  state: HomeState | null
}

/** One machine of a move, local or reached over SSH (`brain-cli move …`). */
export interface MoveSide {
  info(): Promise<SideInfo>
  /** A fresh, empty work dir on this machine (inside its engine root). */
  scratch(name: string): Promise<string>
  /** The engine pauses + brain timers stop; read-only mode. */
  pause(o: { waitMs: number }): Promise<void>
  resume(): Promise<void>
  /** MOVE_BACKUP_FILE, hindsight.dump, brain.tar and manifest.json into `dir`. */
  backup(dir: string): Promise<Manifest>
  /** The names in `dir`'s manifest whose file is missing or differs. */
  verifyFiles(dir: string): Promise<string[]>
  /** Into an empty home (unless `overwrite`): the engine's import --force, pg_restore, unpack the brain. */
  restore(dir: string, o?: { overwrite?: boolean }): Promise<void>
  /** A rollback after `restore` (I3/I6): the target's own engine home, Hindsight data and brain files come back. */
  undoRestore(dir: string): Promise<void>
  /** Starts engine and brain paused (no gateway) and counts; probes chat and Hindsight. */
  trial(): Promise<Manifest['counts']>
  stopTrial(): Promise<void>
  writePending(s: HomeState): Promise<void>
  commitPending(): Promise<HomeState>
  discardPending(): Promise<void>
  writeState(s: HomeState): Promise<void>
  /** The engine resumes + gateway: this machine is the home now. */
  goLive(): Promise<void>
  /** Stops the engine, keeps the brain as a client. */
  goGuest(): Promise<void>
  /** Moves the old engine home aside (`engine/home.resting-<stamp>`); never deletes. */
  rest(stamp: string): Promise<string>
}

/** Carries a backup dir from one side to the other; returns the dir on `to`. */
export interface Transfer {
  send(dir: string, o: { from: MoveSide; to: MoveSide; name: string }): Promise<string>
}

export const PAUSE_WAIT_MS = 10 * 60_000

/** I10: where a move stands, persisted by the coordinating app so a crash can be resumed or rolled back at start. */
export interface MoveJournal {
  stamp: string
  step: MoveStep
  paused: boolean
  /** The target's restore began (its own files may be aside). */
  restoreStarted: boolean
  /** The backup dir on the target. */
  remoteDir: string | null
  /** The source wrote the next state: from here on the move goes forward (or the source reclaims). */
  sourceWrote: boolean
  next: HomeState | null
  sourceId: string
  /** The source took the home back (gen+2) but the target did not confirm it: recovery pushes this to the target. */
  reclaim?: HomeState | null
}

export interface JournalSink {
  save(j: MoveJournal): void
  clear(): void
}

class StepError extends Error {
  constructor(readonly step: MoveStep, readonly cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause))
  }
}

const best = async (fn: () => Promise<unknown>): Promise<void> => {
  try {
    await fn()
  } catch {
    /* best effort: the rollback goes on */
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, code: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new LocalizedError(code)), ms)
    t.unref?.()
    p.then(
      (v) => {
        clearTimeout(t)
        resolve(v)
      },
      (e) => {
        clearTimeout(t)
        reject(e)
      }
    )
  })
}

/**
 * Moves the home from `source` to `target` (spec 30 §4). Any failure before the switch leaves the source running
 * (resumed) and the target a guest. The switch writes the next generation on both sides in a fixed order; if the
 * target fails after the source wrote, the source reclaims with one generation more. Never deletes anything.
 */
export async function runMove(o: {
  source: MoveSide
  target: MoveSide
  transfer: Transfer
  allowOverwrite: boolean
  onProgress: (p: MoveProgress) => void
  now?: () => number
  pauseWaitMs?: number
  journal?: JournalSink
}): Promise<'moved' | 'rolledBack'> {
  const now = o.now ?? Date.now
  const { source, target } = o
  const progress: MoveProgress = {
    steps: Object.fromEntries(MOVE_STEPS.map((s) => [s, 'pending'])) as MoveProgress['steps'],
    error: null,
    errorParams: {}
  }
  const emit = () => o.onProgress(structuredClone(progress))
  const setError = (e: unknown) => {
    const d = decodeError(e)
    progress.error = d?.code ?? 'homebase.moveFailed'
    progress.errorParams = d ? Object.fromEntries(Object.entries(d.params).map(([k, v]) => [k, String(v)])) : { reason: e instanceof Error ? e.message : String(e) }
  }
  const stamp = String(now())
  let paused = false
  let next: HomeState | null = null
  let sourceWrote = false
  let sourceId = ''
  let remoteDir: string | null = null
  let restoreStarted = false
  let current: MoveStep = 'prepare'
  const save = () => {
    try {
      o.journal?.save({ stamp, step: current, paused, restoreStarted, remoteDir, sourceWrote, next, sourceId })
    } catch (e) {
      console.error('Move journal write failed:', e instanceof Error ? e.message : e)
    }
  }
  const step = async <T>(name: MoveStep, fn: () => Promise<T>): Promise<T> => {
    current = name
    save()
    progress.steps[name] = 'running'
    emit()
    try {
      const v = await fn()
      progress.steps[name] = 'done'
      emit()
      return v
    } catch (e) {
      throw new StepError(name, e)
    }
  }
  const fail = (s: StepError) => {
    progress.steps[s.step] = 'failed'
    for (const later of MOVE_STEPS.slice(MOVE_STEPS.indexOf(s.step) + 1)) progress.steps[later] = 'rolledBack'
    setError(s.cause)
    emit()
  }

  try {
    const { src, tgt } = await step('prepare', async () => {
      const [src, tgt] = await Promise.all([source.info(), target.info()])
      sourceId = src.id
      if (src.role !== 'home') throw new LocalizedError('homebase.sourceNotHome')
      if (tgt.state && tgt.state.home === tgt.id) throw new LocalizedError('homebase.targetIsHome')
      if (src.packId !== tgt.packId) throw new LocalizedError('homebase.packMismatch', { source: src.packId, target: tgt.packId })
      if (tgt.freeBytes < 3 * src.estimateBytes) throw new LocalizedError('homebase.noSpace')
      if (!tgt.empty && !o.allowOverwrite) throw new LocalizedError('homebase.targetNotEmpty')
      return { src, tgt }
    })
    const base: HomeState = src.state ?? { homeId: randomUUID(), generation: 0, home: src.id, since: now(), peers: [] }
    const generation = Math.max(base.generation, tgt.state?.generation ?? 0)

    await step('pause', async () => {
      paused = true
      save()
      await withTimeout(source.pause({ waitMs: o.pauseWaitMs ?? PAUSE_WAIT_MS }), o.pauseWaitMs ?? PAUSE_WAIT_MS, 'homebase.pauseTimeout')
    })
    const { dir, manifest } = await step('backup', async () => {
      const dir = await source.scratch(`move-${stamp}`)
      return { dir, manifest: await source.backup(dir) }
    })
    const into = await step('transfer', async () => {
      const d = await o.transfer.send(dir, { from: source, to: target, name: `move-${stamp}` })
      remoteDir = d
      save()
      const bad = await target.verifyFiles(d)
      if (bad.length) throw new LocalizedError('homebase.transferCorrupt', { name: bad[0] })
      return d
    })
    await step('restore', () => {
      restoreStarted = true
      save()
      return target.restore(into, { overwrite: o.allowOverwrite })
    })
    await step('verify', async () => {
      const counts = await target.trial()
      const diff = compareCounts(manifest.counts, counts)
      if (diff.length) throw new LocalizedError('homebase.verifyMismatch', { name: diff[0].name, expected: diff[0].expected, actual: diff[0].actual })
      await target.stopTrial()
    })
    await step('switch', async () => {
      next = { ...base, generation: generation + 1, home: tgt.id, since: now() }
      await target.writePending(next)
      await source.writeState(next)
      sourceWrote = true
      save()
      await target.commitPending()
      await target.goLive()
      // The target runs: from here on the move counts as done, even if the source is slow to stop.
      try {
        await source.goGuest()
      } catch (e) {
        setError(e)
      }
    })
  } catch (e) {
    const s = e instanceof StepError ? e : new StepError('prepare', e)
    fail(s)
    if (sourceWrote && next) {
      // Reclaim: the source becomes home again with one generation more than the half-done switch.
      const half: HomeState = next
      const reclaim: HomeState = { ...half, generation: half.generation + 1, home: sourceId, since: now() }
      // A partition here leaves the target thinking it is home: the journal stays until the target confirms.
      let targetOk = true
      const onTarget = async (fn: () => Promise<unknown>) => {
        try {
          await fn()
        } catch {
          targetOk = false
        }
      }
      await onTarget(() => target.goGuest())
      await onTarget(() => target.discardPending())
      await best(() => source.writeState(reclaim))
      await onTarget(() => target.writeState(reclaim))
      if (restoreStarted && remoteDir) await onTarget(() => target.undoRestore(remoteDir!))
      if (!targetOk) {
        if (paused) await best(() => source.resume())
        try {
          o.journal?.save({ stamp, step: current, paused: false, restoreStarted, remoteDir, sourceWrote, next, sourceId, reclaim })
        } catch (e) {
          console.error('Move journal write failed:', e instanceof Error ? e.message : e)
        }
        return 'rolledBack'
      }
    } else if (s.step !== 'prepare') {
      await best(() => target.stopTrial())
      if (restoreStarted && remoteDir) await best(() => target.undoRestore(remoteDir!))
      await best(() => target.discardPending())
    }
    if (paused) await best(() => source.resume())
    o.journal?.clear()
    return 'rolledBack'
  }

  progress.steps.rest = 'running'
  emit()
  try {
    await source.rest(stamp)
    progress.steps.rest = 'done'
  } catch (e) {
    progress.steps.rest = 'failed'
    setError(e)
  }
  o.journal?.clear()
  emit()
  return 'moved'
}

/**
 * I10: the coordinating app crashed mid-move; at its next start this finishes the move from the journal. Before the
 * source wrote the next state everything is rolled back (target trial stopped, its own files back, pending dropped,
 * source resumed). After it, the move goes forward when the target holds that state, else the source reclaims with
 * one generation more. 'stuck': the other machine did not answer; the journal stays for the next start.
 */
export async function recoverMove(j: MoveJournal, o: { source: MoveSide; target: MoveSide; now?: () => number }): Promise<'resumed' | 'rolledBack' | 'stuck'> {
  const now = o.now ?? Date.now
  const { source, target } = o
  let failed = false
  const attempt = async (fn: () => Promise<unknown>) => {
    try {
      await fn()
    } catch {
      failed = true
    }
  }
  if (j.reclaim) {
    // The source already took the home back; the target must learn it (and give back what it restored).
    const reclaim = j.reclaim
    await attempt(() => target.writeState(reclaim))
    await attempt(() => target.goGuest())
    await attempt(() => target.discardPending())
    if (j.restoreStarted && j.remoteDir) await attempt(() => target.undoRestore(j.remoteDir!))
    await best(() => source.writeState(reclaim))
    return failed ? 'stuck' : 'rolledBack'
  }
  if (j.sourceWrote && j.next) {
    const next = j.next
    let committed = false
    try {
      await target.commitPending()
      committed = true
    } catch {
      try {
        const t = (await target.info()).state
        committed = !!t && t.generation === next.generation && t.home === next.home
      } catch {
        return 'stuck'
      }
    }
    if (committed) {
      await attempt(() => target.goLive())
      if (failed) return 'stuck'
      await best(() => source.goGuest())
      return 'resumed'
    }
    const reclaim: HomeState = { ...next, generation: next.generation + 1, home: j.sourceId, since: now() }
    await attempt(() => target.writeState(reclaim))
    await attempt(() => source.writeState(reclaim))
    await best(() => target.goGuest())
    if (j.restoreStarted && j.remoteDir) await best(() => target.undoRestore(j.remoteDir!))
    if (j.paused) await attempt(() => source.resume())
    return failed ? 'stuck' : 'rolledBack'
  }
  await attempt(() => target.stopTrial())
  if (j.restoreStarted && j.remoteDir) await attempt(() => target.undoRestore(j.remoteDir!))
  await attempt(() => target.discardPending())
  if (j.paused) await attempt(() => source.resume())
  return failed ? 'stuck' : 'rolledBack'
}


/**
 * C1: the start gate found the other machine behind (a lower generation, or no home.json). It gets the winning state,
 * then stands down (or, when the winner names it, goes live).
 */
export async function tellPeer(peer: Pick<MoveSide, 'writeState' | 'goGuest' | 'goLive'>, winner: HomeState, peerId: string): Promise<void> {
  await peer.writeState(winner)
  if (winner.home === peerId) await peer.goLive()
  else await peer.goGuest()
}
