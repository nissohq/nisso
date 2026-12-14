import fs from 'node:fs'
import { join } from 'node:path'
import type { EngineMode } from '../../shared/engine'
import { homeMode, type HomeState } from '../../shared/homebase'
import { machineId } from './machine-id'
import {
  commitPending,
  discardPending,
  discardStalePending,
  PENDING_FILE,
  readHomeState,
  readHomeStateDetailed,
  readPending,
  resolve,
  roleOf,
  writeHomeState,
  type HomeStateDetail
} from './state'

/** What may start on this machine. `background` gates the pollers and timers (the Mac tray stays). */
export interface StartPlan {
  engine: boolean
  background: boolean
  push: boolean
  /** A guest Mac shows the home's web UI (Task 13). */
  guestUi: boolean
  /** Two homes (or an unreadable home.json): nothing runs until the user picks the real one. */
  conflict: boolean
}

/** Today's behaviour: everything runs. External mode and a Mac-only user (no home.json) always get this. */
export const TODAY: Readonly<StartPlan> = Object.freeze({ engine: true, background: true, push: true, guestUi: false, conflict: false })
const NOTHING: StartPlan = { engine: false, background: false, push: false, guestUi: false, conflict: false }

/**
 * The pure start rule. Shared mode (spec 2026-12-12 §11): both machines run everything. Move mode (a v1 home.json,
 * kept only for migration): only the home runs the engine, the timers and push.
 */
export function startPlan(o: { mode: EngineMode; detail: HomeStateDetail; selfId: string; kind?: 'mac' | 'server'; pendingSwitch?: boolean }): StartPlan {
  if (o.mode !== 'builtin') return { ...TODAY }
  if (o.detail.corrupt) return { ...NOTHING, conflict: true }
  if (o.detail.state && homeMode(o.detail.state) === 'shared') return { ...TODAY }
  // A switch half done here, and nobody confirmed how it ended (C1): nothing runs until the user picks.
  if (o.pendingSwitch) return { ...NOTHING, conflict: true }
  const role = roleOf(o.detail.state, o.selfId)
  if (role === 'home') return { ...TODAY }
  if (role === 'conflict') return { ...NOTHING, conflict: true }
  return { ...NOTHING, guestUi: o.kind !== 'server' }
}

/**
 * The start gate's I/O: external mode reads nothing; builtin reads `<userData>/homebase/home.json` (one `existsSync`
 * when it is missing). The machine id is created and a stale pending switch file dropped only when a home.json exists.
 */
export function computeStartPlan(o: {
  mode: EngineMode
  userData: string
  kind?: 'mac' | 'server'
  /** A VPS (C1): without a home.json it is a guest until a move commits there; a lone pending file is a conflict. */
  freshIsGuest?: boolean
  read?: (dir: string) => HomeStateDetail
  /** Called only when a home.json exists (homebase is in use): the place for further homebase start checks. */
  onState?: (s: HomeState) => void
}): StartPlan {
  if (o.mode !== 'builtin') return { ...TODAY }
  const dir = join(o.userData, 'homebase')
  const detail = (o.read ?? readHomeStateDetailed)(dir)
  if (!detail.state && !detail.corrupt) {
    if (!o.freshIsGuest) return { ...TODAY }
    return fs.existsSync(join(dir, PENDING_FILE)) ? { ...NOTHING, conflict: true } : { ...NOTHING }
  }
  let pendingSwitch = false
  if (detail.state) {
    discardStalePending(dir, detail.state.generation)
    pendingSwitch = readPending(dir) !== null
    o.onState?.(detail.state)
  }
  return startPlan({ mode: o.mode, detail, selfId: machineId(o.userData), kind: o.kind, pendingSwitch })
}

/** The other machine's committed state, or 'unreachable'. `state: null`: it answered and has no home.json. */
export type PeerAnswer = { state: HomeState | null } | 'unreachable'

/**
 * C1: the cross-machine half of the start gate, run before `computeStartPlan` when a home.json exists. The other
 * machine's state decides with `resolve()` (the higher generation wins; an equal one naming two homes is a conflict).
 * A half-done switch (a newer pending file) is committed when the other side already wrote that very state, dropped
 * otherwise; with the peer unreachable it stays, and the gate then reports a conflict. When this machine's state is
 * newer, the other one is told (`converge`); when the other one's is newer, it is adopted here.
 */
export async function reconcileWithPeer(o: {
  userData: string
  askPeer: (local: HomeState) => Promise<PeerAnswer>
  converge?: (winner: HomeState) => Promise<void>
  /** False once the caller gave up waiting (the app started without this answer): then nothing is written. */
  stillValid?: () => boolean
}): Promise<{ conflict: boolean }> {
  const dir = join(o.userData, 'homebase')
  const local = readHomeState(dir)
  if (!local) return { conflict: false } // missing: today; corrupt: the local gate already says conflict
  // Shared mode: no home to agree on; nothing is asked or written.
  if (homeMode(local) === 'shared') return { conflict: false }
  const selfId = machineId(o.userData)
  if (!local.peers.some((p) => p.id !== selfId)) return { conflict: false }
  discardStalePending(dir, local.generation)
  const pending = readPending(dir)
  let answer: PeerAnswer
  try {
    answer = await o.askPeer(local)
  } catch {
    answer = 'unreachable'
  }
  if (answer === 'unreachable' || o.stillValid?.() === false) return { conflict: pending !== null }
  const remote = answer.state
  if (remote && remote.homeId !== local.homeId) return { conflict: true }
  let cur = local
  if (pending) {
    if (remote && remote.generation === pending.generation && remote.home === pending.home) cur = commitPending(dir)
    else discardPending(dir)
  }
  if (resolve(cur, remote, selfId) === 'conflict') return { conflict: true }
  if (remote && remote.generation > cur.generation) {
    writeHomeState(dir, remote)
  } else if (!remote || remote.generation < cur.generation) {
    try {
      await o.converge?.(cur)
    } catch (e) {
      console.error('Homebase: telling the other machine failed:', e instanceof Error ? e.message : e)
    }
  }
  return { conflict: false }
}
