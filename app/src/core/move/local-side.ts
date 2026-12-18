import { MOVE_BACKUP_FILE, RESTING_MARKER } from '../../shared/legacy-names'
import fs from 'node:fs'
import { join, resolve } from 'node:path'
import { assertBuiltinPath, builtinLayout, protectedEngineHomes, type BuiltinLayout } from '../../main/engine/paths'
import { readPackManifest } from '../../main/engine/pack-manifest'
import { readEngineState } from '../../main/engine/state'
import { BACKUP_TIMEOUT_MS, type Engine } from '../../main/engine/types'
import { LocalizedError } from '../../shared/i18n/errors'
import type { Exec } from '../exec'
import { machineId } from '../homebase/machine-id'
import { commitPending, discardPending, readHomeState, roleOf, writeHomeState, writePending } from '../homebase/state'
import { BRAIN_FILES, packBrain, stageBrain, swapBrain, undoBrain } from './brain-archive'
import type { MoveSide } from './machine'
import { buildManifest, checkFiles, readManifest, writeManifest, type Manifest } from './manifest'
import { NISSO_BACKUP_DIR, nissoDb, nissoHomes, nissoProfileHome } from './nisso'
import type { PgTools } from './pg'
import type { MemoryBackend } from '../../shared/engine'

export const RESTING_DAYS = 30
const DAY_MS = 86_400_000
/** `<move dir>/undo/`: what a restore put aside on the target, for `undoRestore` (I3/I6). */
const UNDO_DIR = 'undo'
const UNDO_FILE = 'undo.json'

interface UndoRecord {
  /** The engine home before the restore: none, or moved aside to `replaced`. */
  replaced: string | null
  /** A dump of the target's own Hindsight database before `pg_restore --clean`. */
  pgBefore: string | null
  /** pg0 had no data before the restore: a rollback puts the restored cluster aside, leaving pg0 empty again. */
  pgWasEmpty?: boolean
  done: boolean
}
const NAME = /^[A-Za-z0-9._-]+$/

/** A resting home may be offered for deletion after 30 days (the deletion itself is always the user's action). */
export function restingDue(restedAt: number, now: number): boolean {
  return now - restedAt >= RESTING_DAYS * DAY_MS
}

export interface LocalSideOptions {
  engine: Engine
  userData: string
  /** The running brain (in-process): its timers and read-only mode (a frozen brain writes none of its files). */
  brain: { stopTimers(): void; startTimers(): void; setReadOnly(on: boolean): void }
  pg: PgTools
  /** pg0's port and database (the engine knows them; they are not in its state file). */
  pgConn: () => { port: number; db: string }
  tar: Exec
  counters: () => Promise<Manifest['counts']>
  probes: { chat(): Promise<boolean>; hindsight(): Promise<boolean> }
  /** Nisso memory (Task 31): this machine's backend and the plugin's consistent snapshot. Without it: Hindsight only. */
  memory?: {
    backend(): MemoryBackend
    snapshot(home: string, out: string): Promise<void>
  }
  now?: () => number
  /** The VPS runs its core pack from a fixed dir (the server pack's engine-pack), not as an installed runtime pack. */
  packDir?: string
}

export interface LocalMoveSide extends MoveSide {
  /** The only deletion: a resting home, after an explicit confirm, once another machine is the verified home. */
  deleteResting(o: { path: string; confirm: boolean }): Promise<void>
}

const real = (p: string): string => {
  try {
    return fs.realpathSync.native(p)
  } catch {
    return resolve(p)
  }
}

function sizeOf(p: string): number {
  let n = 0
  const walk = (q: string) => {
    let st: fs.Stats
    try {
      st = fs.lstatSync(q)
    } catch {
      return
    }
    if (st.isDirectory()) for (const e of fs.readdirSync(q)) walk(join(q, e))
    else n += st.size
  }
  walk(p)
  return n
}

const isEmptyDir = (p: string): boolean => !fs.existsSync(p) || fs.readdirSync(p).length === 0

/**
 * This machine as one side of a move. Built-in engine only: the external engine (the owner's own `~/.hermes`) and any
 * engine whose home is a protected engine home are refused here, so no move can ever touch them.
 */
export function localSide(o: LocalSideOptions): LocalMoveSide {
  if (o.engine.mode !== 'builtin') throw new LocalizedError('homebase.externalRefused')
  const homeReal = real(o.engine.home())
  if (protectedEngineHomes().some((h) => real(h) === homeReal)) throw new LocalizedError('homebase.protectedHome')
  const { engine, userData } = o
  const layout: BuiltinLayout = builtinLayout(userData)
  if (real(layout.home) !== homeReal) throw new LocalizedError('homebase.protectedHome')
  const hb = join(userData, 'homebase')
  const now = o.now ?? Date.now
  const id = () => machineId(userData)
  const inRoot = (p: string) => assertBuiltinPath(p, layout)

  const cli = async (step: string, args: string[]) => {
    const r = await engine.cli(args, { cwd: layout.root, timeoutMs: BACKUP_TIMEOUT_MS })
    if (r.code !== 0) throw new LocalizedError('homebase.engineCli', { step, code: r.code })
  }
  const stampOk = (stamp: string) => {
    if (!NAME.test(stamp)) throw new LocalizedError('engine.pathOutside')
  }
  const restingPaths = (stamp: string) => ({ home: inRoot(`${layout.home}.resting-${stamp}`), pg0: inRoot(`${layout.hindsightPg0}.resting-${stamp}`) })
  /** This machine's own undo area for a restore from `dir` (outside the transferred dir). */
  const undoDir = (dir: string) => {
    const name = resolve(dir).split('/').pop() ?? ''
    if (!NAME.test(name)) throw new LocalizedError('engine.pathOutside')
    return inRoot(join(layout.root, 'move', `${UNDO_DIR}-${name}`))
  }
  /** Hindsight's database moves only in Hindsight mode (without the memory option: always, as before). */
  const hindsightOn = () => !o.memory || o.memory.backend() === 'hindsight'
  /**
   * After `hermes import`, before anything starts: each snapshot becomes the profile's `nisso_memory/memory.db`. The
   * copy that came in the zip (of a live WAL database) is not trusted: it goes aside into the undo dir, never deleted.
   */
  const placeNisso = (dir: string, undo: string) => {
    const src = join(dir, NISSO_BACKUP_DIR)
    if (!fs.existsSync(src)) return
    for (const f of fs.readdirSync(src).filter((n) => n.endsWith('.db')).sort()) {
      const profile = f.slice(0, -3)
      if (!NAME.test(profile)) throw new LocalizedError('engine.pathOutside')
      const db = inRoot(nissoDb(nissoProfileHome(layout.home, profile)))
      const aside = inRoot(join(undo, 'nisso-imported', profile))
      for (const ext of ['', '-wal', '-shm']) {
        if (!fs.existsSync(db + ext)) continue
        fs.mkdirSync(aside, { recursive: true, mode: 0o700 })
        fs.renameSync(db + ext, join(aside, `memory.db${ext}`))
      }
      fs.mkdirSync(join(db, '..'), { recursive: true })
      fs.copyFileSync(join(src, f), db)
    }
  }
  const isGuest = () => {
    const s = readHomeState(hb)
    return s !== null && roleOf(s, id()) === 'guest' ? s : null
  }

  /** The running core pack's id: the installed one, else the fixed pack dir's (a move needs the same id on both sides). */
  const packId = (): string => {
    const active = readEngineState(layout).core.active
    if (active) return active
    if (!o.packDir) return 'none'
    try {
      return readPackManifest(o.packDir).id
    } catch {
      return 'none'
    }
  }

  const side: LocalMoveSide = {
    async info() {
      const state = readHomeState(hb)
      const st = fs.statfsSync(userData)
      return {
        id: id(),
        packId: packId(),
        role: roleOf(state, id()),
        empty: isEmptyDir(layout.home),
        freeBytes: Number(st.bavail) * Number(st.bsize),
        estimateBytes: sizeOf(layout.home) + sizeOf(layout.hindsightPg0) + BRAIN_FILES.reduce((n, f) => n + sizeOf(join(userData, f)), 0),
        state
      }
    },
    async scratch(name) {
      if (!NAME.test(name)) throw new LocalizedError('engine.pathOutside')
      const dir = inRoot(join(layout.root, 'move', name))
      if (!isEmptyDir(dir)) throw new LocalizedError('homebase.targetNotEmpty')
      // Bot tokens, VAPID and device keys pass through here: owner-only.
      fs.mkdirSync(join(layout.root, 'move'), { recursive: true, mode: 0o700 })
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
      fs.chmodSync(dir, 0o700)
      return dir
    },
    async pause() {
      o.brain.stopTimers()
      o.brain.setReadOnly(true)
      await cli('pause', ['pause'])
    },
    async resume() {
      await cli('resume', ['resume'])
      o.brain.setReadOnly(false)
      o.brain.startTimers()
    },
    async backup(dir) {
      inRoot(dir)
      await cli('backup', ['backup', '-o', inRoot(join(dir, MOVE_BACKUP_FILE)), '-k', '0'])
      if (hindsightOn()) await o.pg.dump({ ...o.pgConn(), out: inRoot(join(dir, 'hindsight.dump')) })
      // Each profile's Nisso memory as a consistent snapshot (VACUUM INTO), whatever the backend: the data is the user's.
      if (o.memory) {
        for (const h of nissoHomes(layout.home)) await o.memory.snapshot(h.home, inRoot(join(dir, NISSO_BACKUP_DIR, `${h.profile}.db`)))
      }
      await packBrain(userData, inRoot(join(dir, 'brain.tar')), o.tar)
      const state = readHomeState(hb)
      const m = await buildManifest(dir, { homeId: state?.homeId ?? '', packId: packId(), createdAt: now(), counts: await o.counters() })
      writeManifest(dir, m)
      return m
    },
    async verifyFiles(dir) {
      return checkFiles(dir, readManifest(dir))
    },
    async restore(dir, opts = {}) {
      const bad = await checkFiles(dir, readManifest(dir))
      if (bad.length) throw new LocalizedError('homebase.transferCorrupt', { name: bad[0] })
      if (!isEmptyDir(layout.home) && !opts.overwrite) throw new LocalizedError('homebase.targetNotEmpty')
      const undo = undoDir(dir)
      fs.mkdirSync(undo, { recursive: true, mode: 0o700 })
      const rec: UndoRecord = { replaced: null, pgBefore: null, done: false }
      const save = () => fs.writeFileSync(join(undo, UNDO_FILE), JSON.stringify(rec))
      save()
      if (!isEmptyDir(layout.home)) {
        // Overwrite never deletes: the old home goes aside.
        rec.replaced = inRoot(`${layout.home}.replaced-${now()}`)
        fs.renameSync(layout.home, rec.replaced)
        save()
      }
      // The running app on this machine must not write over what comes in (a guest Mac before its relaunch).
      o.brain.setReadOnly(true)
      fs.mkdirSync(inRoot(layout.home), { recursive: true })
      await cli('restore', ['import', '--force', join(dir, MOVE_BACKUP_FILE)])
      // Nisso memory lands before the engine starts (nothing may open the zip's copy first).
      placeNisso(dir, undo)
      // A backup made in Nisso mode carries no Hindsight database: pg0 is not started for it.
      if (fs.existsSync(join(dir, 'hindsight.dump'))) {
        const hadPg = !isEmptyDir(layout.hindsightPg0)
        rec.pgWasEmpty = !hadPg
        save()
        // pg0 runs inside Hindsight: up without the gateway (spec §4.6), as for the trial. Review I2: Hindsight starts
        // for the dump whatever this machine's own backend is (its prefs arrive with the brain files, later).
        await engine.start({ gateway: false, hindsight: true })
        if (hadPg) {
          // I6: --clean drops the target's own database objects; a dump of them first, for undoRestore.
          rec.pgBefore = inRoot(join(undo, 'hindsight.before.dump'))
          await o.pg.dump({ ...o.pgConn(), out: rec.pgBefore })
          save()
        }
        await o.pg.restore({ ...o.pgConn(), file: join(dir, 'hindsight.dump') })
      }
      await stageBrain(join(dir, 'brain.tar'), inRoot(join(undo, 'stage')), o.tar)
      swapBrain(join(undo, 'stage'), userData, inRoot(join(undo, 'before')))
    },
    async undoRestore(dir) {
      const undo = undoDir(dir)
      let rec: UndoRecord
      try {
        rec = JSON.parse(fs.readFileSync(join(undo, UNDO_FILE), 'utf8')) as UndoRecord
      } catch {
        return // no restore began here
      }
      if (rec.done) return
      if (rec.pgBefore && fs.existsSync(rec.pgBefore)) {
        await engine.stop()
        await engine.start({ gateway: false, hindsight: true })
        await o.pg.restore({ ...o.pgConn(), file: inRoot(rec.pgBefore) })
      }
      await engine.stop()
      undoBrain(userData, join(undo, 'before'), inRoot(join(undo, 'aside')))
      const stamp = now()
      // The target had no Hindsight data: the restored cluster goes aside (never deleted), pg0 starts empty again.
      if (rec.pgWasEmpty && !isEmptyDir(layout.hindsightPg0)) fs.renameSync(inRoot(layout.hindsightPg0), inRoot(`${layout.hindsightPg0}.rolledback-${stamp}`))
      // Never deleted: the restored home goes aside, the target's own one comes back.
      if (fs.existsSync(layout.home)) fs.renameSync(layout.home, inRoot(`${layout.home}.rolledback-${stamp}`))
      if (rec.replaced && fs.existsSync(rec.replaced)) fs.renameSync(inRoot(rec.replaced), layout.home)
      fs.writeFileSync(join(undo, UNDO_FILE), JSON.stringify({ ...rec, done: true }))
      o.brain.setReadOnly(false)
    },
    async trial() {
      // I9: the trial never starts the gateway (the source is paused; no Telegram turn may land here). The restored
      // prefs decide Hindsight (backend() re-reads them), not the ones this process loaded before the swap.
      await engine.start({ gateway: false, hindsight: hindsightOn() })
      const counts = await o.counters()
      if (!(await o.probes.chat())) throw new LocalizedError('homebase.probeFailed', { name: 'chat' })
      if (hindsightOn() && !(await o.probes.hindsight())) throw new LocalizedError('homebase.probeFailed', { name: 'hindsight' })
      return counts
    },
    async stopTrial() {
      await engine.stop()
    },
    async writePending(s) {
      writePending(hb, s)
    },
    async commitPending() {
      return commitPending(hb)
    },
    async discardPending() {
      discardPending(hb)
    },
    async writeState(s) {
      writeHomeState(hb, s)
    },
    async goLive() {
      await engine.start()
      await cli('goLive', ['resume'])
      o.brain.setReadOnly(false)
      o.brain.startTimers()
    },
    async goGuest() {
      o.brain.stopTimers()
      await engine.stop()
    },
    async rest(stamp) {
      stampOk(stamp)
      // Only after the switch: another machine is the home, so the home here is a verified copy's original.
      const state = isGuest()
      if (!state) throw new LocalizedError('homebase.restNotVerified')
      const to = restingPaths(stamp)
      if (fs.existsSync(to.home)) throw new LocalizedError('homebase.targetNotEmpty')
      fs.renameSync(inRoot(layout.home), to.home)
      if (fs.existsSync(layout.hindsightPg0)) fs.renameSync(inRoot(layout.hindsightPg0), to.pg0)
      fs.writeFileSync(join(to.home, RESTING_MARKER), JSON.stringify({ stamp, at: now(), generation: state.generation, pg0: to.pg0 }))
      return to.home
    },
    async deleteResting(d) {
      const m = /\.resting-([A-Za-z0-9._-]+)$/.exec(d.path)
      if (!m || resolve(d.path) !== `${layout.home}.resting-${m[1]}`) throw new LocalizedError('engine.pathOutside')
      const paths = restingPaths(m[1])
      if (d.confirm !== true) throw new LocalizedError('homebase.confirmRequired')
      let marker: { generation?: unknown }
      try {
        marker = JSON.parse(fs.readFileSync(join(paths.home, RESTING_MARKER), 'utf8'))
      } catch {
        throw new LocalizedError('homebase.restNotVerified')
      }
      const state = isGuest()
      if (!state || typeof marker.generation !== 'number' || state.generation < marker.generation) throw new LocalizedError('homebase.restNotVerified')
      fs.rmSync(paths.home, { recursive: true, force: true })
      fs.rmSync(paths.pg0, { recursive: true, force: true })
    }
  }
  return side
}

/** Resting homes under `<userData>/engine` with the time they were put aside. */
export function findResting(userData: string): { path: string; at: number }[] {
  const layout = builtinLayout(userData)
  let names: string[]
  try {
    names = fs.readdirSync(layout.root)
  } catch {
    return []
  }
  const out: { path: string; at: number }[] = []
  for (const n of names.filter((x) => x.startsWith('home.resting-'))) {
    try {
      const m = JSON.parse(fs.readFileSync(join(layout.root, n, RESTING_MARKER), 'utf8')) as { at?: unknown }
      if (typeof m.at === 'number') out.push({ path: join(layout.root, n), at: m.at })
    } catch {
      /* no marker: not ours to offer */
    }
  }
  return out
}
