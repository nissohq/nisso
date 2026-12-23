import fs from 'node:fs'
import { join } from 'node:path'
import { isHealthy } from './builtin'
import { defaultSelfTest, installPack, SELFTEST_MARKER, type InstallOptions } from './install'
import { trackEngineInstall } from './readiness'
import { DOWNLOAD_RETRY } from './download'
import { packFor, type EngineLock, type PackKind, type PackRef } from './lock'
import { readPackManifest } from './pack-manifest'
import { assertBuiltinPath, type BuiltinLayout } from './paths'
import { ENGINE_RELEASE_PUBLIC_KEY } from './release-key'
import { engineFetch } from './test-build'
import { dropUnreferencedPack, readEngineState, writeEngineState, type EngineState } from './state'
import { BACKUP_TIMEOUT_MS, type Engine } from './types'

const WAIT_RUNNING_MS = 120_000
const KEEP_PREVIOUS_MS = 7 * 24 * 60 * 60 * 1000
/** Backups and home snapshots kept (the newest ones). */
const KEEP_COPIES = 2
/** The explicit output path argument of `hermes backup` (`-o/--output`, hermes_cli/subcommands/backup.py:23-26 at the
 * pinned v0.23.6). Only a full backup honours it: `--quick` ignores it and writes `<home>/state-snapshots/` (main.py:1972-1979). */
export const BACKUP_OUTPUT_FLAG = '--output'

/**
 * - `none`: the pinned pack is active. `skipped`: nothing to do or a step failed before the switch (or a quit).
 * - `download`: the pinned pack is not on disk yet; download it in the background (prefetchPinned), it applies next launch.
 * - `blocked`: the pinned pack was rolled back before; only a manual retry (clearUpgradeFailure) tries it again.
 * - `repaired`: the active pack was missing, the installed pinned one took over (nothing to protect, no backup).
 */
export type UpgradeResult = 'none' | 'upgraded' | 'rolled-back' | 'skipped' | 'download' | 'blocked' | 'repaired'

export interface UpgradeOptions {
  layout: BuiltinLayout
  lock: EngineLock
  engine: Engine
  now?: () => number
  waitRunningMs?: number
  platform?: { platform: string; arch: string }
  /** Quit: nothing more is started. A switch already made keeps its verify marker; the next launch resumes it. */
  signal?: AbortSignal
}

const readState = (layout: BuiltinLayout) => readEngineState(layout)
const editState = (layout: BuiltinLayout, f: (s: EngineState) => EngineState) => writeEngineState(layout, f(readEngineState(layout)))

/** The pack dir holds a self-tested pack with this id (what installPack leaves behind). */
function installed(layout: BuiltinLayout, id: string): boolean {
  try {
    const dir = layout.runtime(id)
    return fs.readFileSync(join(dir, SELFTEST_MARKER), 'utf8').trim() === id && readPackManifest(dir).id === id
  } catch {
    return false
  }
}

/** The pack dir has a readable core manifest (the engine can start it). */
function runnable(layout: BuiltinLayout, id: string): boolean {
  try {
    const m = readPackManifest(layout.runtime(id))
    return m.kind === 'core' && !!m.hermes
  } catch {
    return false
  }
}

/** The core (serve, and the gateway unless gated) is healthy; a degraded Hindsight does not count against it. */
const coreOk = (engine: Engine) => (engine.coreHealthy ? engine.coreHealthy() : isHealthy(engine.status(), engine.statusDetail()))

/** Core healthy within `ms`; false on timeout or abort. Status events plus a poll (a serve change need not change the status). */
function waitHealthy(engine: Engine, ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (coreOk(engine)) return resolve(true)
    if (signal?.aborted) return resolve(false)
    let off = () => {}
    const done = (v: boolean) => {
      clearTimeout(timer)
      clearInterval(poll)
      off()
      signal?.removeEventListener('abort', onAbort)
      resolve(v)
    }
    const onAbort = () => done(false)
    const timer = setTimeout(() => done(false), ms)
    const poll = setInterval(() => coreOk(engine) && done(true), 250)
    off = engine.on('status', () => {
      if (coreOk(engine)) done(true)
    })
    signal?.addEventListener('abort', onAbort)
  })
}

/** Deletes all but the newest `keep` entries of `dir` (by mtime), inside the engine root. */
function prune(layout: BuiltinLayout, dir: string, keep = KEEP_COPIES): void {
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch {
    return
  }
  const byAge = names
    .map((n) => ({ n, t: fs.statSync(join(dir, n)).mtimeMs }))
    .sort((a, b) => b.t - a.t || (a.n < b.n ? 1 : -1))
  for (const { n } of byAge.slice(keep)) fs.rmSync(assertBuiltinPath(join(dir, n), layout), { recursive: true, force: true })
}

/** Copies a home without sockets and FIFOs (a live socket cannot be copied). */
function copyHome(from: string, to: string): void {
  fs.cpSync(from, to, {
    recursive: true,
    verbatimSymlinks: true,
    filter: (src) => {
      const st = fs.lstatSync(src)
      return !st.isSocket() && !st.isFIFO()
    }
  })
}

/** Spec §4 "Update": after 7 days with a healthy start since the switch, the previous core pack goes. */
function cleanupPrevious(layout: BuiltinLayout, now: number): void {
  const s = readState(layout)
  const { previous, active, activatedAt, verifying } = s.core
  if (!previous || previous === active || activatedAt === null || verifying) return
  if (now - activatedAt <= KEEP_PREVIOUS_MS) return
  if (s.lastHealthyAt === null || s.lastHealthyAt <= activatedAt) return
  fs.rmSync(assertBuiltinPath(layout.runtime(previous), layout), { recursive: true, force: true })
  editState(layout, (x) => ({ ...x, core: { ...x.core, previous: null } }))
}

/** Manual retry (Engine section): the failed target may be tried again. */
export function clearUpgradeFailure(layout: BuiltinLayout): void {
  if (readState(layout).upgradeFailed) editState(layout, (s) => ({ ...s, upgradeFailed: null }))
}

/**
 * The verify step after a switch to `target` (also resumed at launch after a crash): start, wait for a healthy core,
 * then commit, or roll back to `previous` with the home snapshot and record the failed target.
 */
async function verify(o: UpgradeOptions, now: () => number): Promise<UpgradeResult> {
  const { layout, engine } = o
  const { verifying: target, previous: old, snapshot } = readState(layout).core
  if (!target) return 'none'
  if (o.signal?.aborted) return 'skipped'
  await engine.start().catch(() => undefined)
  if (await waitHealthy(engine, o.waitRunningMs ?? WAIT_RUNNING_MS, o.signal)) {
    editState(layout, (s) => ({ ...s, core: { ...s.core, verifying: null } }))
    return 'upgraded'
  }
  // A quit: the marker stays, the next launch verifies again.
  if (o.signal?.aborted) return 'skipped'
  if (!old || !runnable(layout, old)) {
    // Nothing runnable to go back to: stay on the new pack, the status shows the problem.
    editState(layout, (s) => ({ ...s, core: { ...s.core, verifying: null } }))
    return 'upgraded'
  }

  console.error(`Engine upgrade: ${target} did not get healthy; rolling back to ${old}`)
  await engine.stop()
  editState(layout, (s) => ({ ...s, core: { ...s.core, rollingBack: true } }))
  return finishRollback(o, now)
}

/**
 * The rollback after the decision (also resumed at launch after a crash): the snapshot is copied to `home.tmp`,
 * `home` removed and `home.tmp` renamed into place; only then the state goes back to the old pack and the marker and
 * snapshot are cleared. A crash anywhere leaves `rollingBack` set and the snapshot in place.
 */
async function finishRollback(o: UpgradeOptions, now: () => number): Promise<UpgradeResult> {
  const { layout, engine } = o
  const { verifying: target, previous: old, snapshot } = readState(layout).core
  if (snapshot) {
    const snap = assertBuiltinPath(join(layout.snapshots, snapshot), layout)
    if (fs.existsSync(snap)) {
      const home = assertBuiltinPath(layout.home, layout)
      const tmp = assertBuiltinPath(homeTmp(layout), layout)
      fs.rmSync(tmp, { recursive: true, force: true })
      copyHome(snap, tmp)
      fs.rmSync(home, { recursive: true, force: true })
      fs.renameSync(tmp, home)
    }
  }
  editState(layout, (s) => ({
    ...s,
    core: { ...s.core, active: old ?? s.core.active, previous: target, activatedAt: now(), verifying: null, snapshot: null, rollingBack: false },
    upgradeFailed: target ? { target, failedAt: now() } : s.upgradeFailed
  }))
  if (!o.signal?.aborted) await engine.start().catch(() => undefined)
  return 'rolled-back'
}

const homeTmp = (layout: BuiltinLayout) => `${layout.home}.tmp`

/** A crash during a restore: a complete `home.tmp` (home already removed) is renamed into place; a partial one
 * (home still there) is removed. */
function recoverHomeTmp(layout: BuiltinLayout): void {
  const tmp = assertBuiltinPath(homeTmp(layout), layout)
  if (!fs.existsSync(tmp)) return
  const home = assertBuiltinPath(layout.home, layout)
  if (!fs.existsSync(home)) fs.renameSync(tmp, home)
  else fs.rmSync(tmp, { recursive: true, force: true })
}

/**
 * Built-in mode, at launch before the engine's own start (or on a manual retry):
 * 1. a pending verify marker (crash mid-upgrade) is resumed;
 * 2. a pinned core pack that is installed and not a failed target is applied: `hermes backup` to an explicit path
 *    under `backups/`, stop, snapshot of `home` under `snapshots/`, switch with the verify marker, then verify;
 * 3. a pinned pack not on disk yet gives `download` (the old engine starts first; the pack applies next launch).
 */
export async function upgradeAtLaunch(o: UpgradeOptions): Promise<UpgradeResult> {
  const { layout, engine } = o
  const now = o.now ?? Date.now
  const plat = o.platform ?? { platform: process.platform, arch: process.arch }

  recoverHomeTmp(layout)
  if (readState(layout).core.rollingBack) return finishRollback(o, now)
  if (readState(layout).core.verifying) return verify(o, now)

  try {
    cleanupPrevious(layout, now())
  } catch (e) {
    console.error('Engine upgrade cleanup failed:', e instanceof Error ? e.message : e)
  }

  const ref = packFor(o.lock, 'core', plat.platform, plat.arch)
  const before = readState(layout)
  const old = before.core.active
  if (!ref || !old) return 'skipped'
  if (ref.id === old) return 'none'
  if (before.upgradeFailed?.target === ref.id) return 'blocked'
  if (!installed(layout, ref.id)) return 'download'

  if (!runnable(layout, old)) {
    // The active pack is gone: nothing to back up or protect.
    editState(layout, (s) => ({ ...s, core: { ...s.core, active: ref.id, previous: null, activatedAt: now(), verifying: null, snapshot: null } }))
    dropUnreferencedPack(layout, before.core.previous)
    dropUnreferencedPack(layout, old)
    return 'repaired'
  }
  if (o.signal?.aborted) return 'skipped'

  const stamp = now()
  try {
    const out = join(assertBuiltinPath(layout.backups, layout), `${old}-${stamp}.zip`)
    fs.mkdirSync(layout.backups, { recursive: true })
    const r = await engine.cli(['backup', BACKUP_OUTPUT_FLAG, out], { cwd: layout.backups, timeoutMs: BACKUP_TIMEOUT_MS })
    if (r.code !== 0 || !fs.existsSync(out)) {
      console.error(`Engine upgrade: backup failed (exit ${r.code}); staying on ${old}`)
      return 'skipped'
    }
    prune(layout, layout.backups)
  } catch (e) {
    console.error('Engine upgrade: backup failed;', e instanceof Error ? e.message : e)
    return 'skipped'
  }
  if (o.signal?.aborted) return 'skipped'

  await engine.stop()
  const snapshot = `${old}-${stamp}`
  try {
    fs.mkdirSync(assertBuiltinPath(layout.snapshots, layout), { recursive: true })
    const home = assertBuiltinPath(layout.home, layout)
    if (fs.existsSync(home)) copyHome(home, assertBuiltinPath(join(layout.snapshots, snapshot), layout))
    else fs.mkdirSync(assertBuiltinPath(join(layout.snapshots, snapshot), layout))
    prune(layout, layout.snapshots)
  } catch (e) {
    console.error('Engine upgrade: home snapshot failed;', e instanceof Error ? e.message : e)
    fs.rmSync(join(layout.snapshots, snapshot), { recursive: true, force: true })
    return 'skipped'
  }
  // The switch and its verify marker land in one write.
  editState(layout, (s) => ({ ...s, core: { ...s.core, active: ref.id, previous: old, activatedAt: now(), verifying: ref.id, snapshot } }))
  dropUnreferencedPack(layout, before.core.previous)
  return verify(o, now)
}

/** Downloads the pinned core pack in the background (not over a failed target or one already there); true when it ran. */
export async function prefetchPinned(o: {
  layout: BuiltinLayout
  lock: EngineLock
  install: (ref: PackRef, kind: PackKind) => Promise<{ packId: string }>
  platform?: { platform: string; arch: string }
}): Promise<boolean> {
  const plat = o.platform ?? { platform: process.platform, arch: process.arch }
  const ref = packFor(o.lock, 'core', plat.platform, plat.arch)
  const s = readState(o.layout)
  if (!ref || !s.core.active || ref.id === s.core.active || s.upgradeFailed?.target === ref.id || installed(o.layout, ref.id)) return false
  await o.install(ref, 'core')
  return true
}

type MemoryKind = 'memory' | 'memory-local'
const MEMORY_KINDS: MemoryKind[] = ['memory', 'memory-local']

/** The pinned pack of `kind` when it should replace the installed one; else null. Hindsight: only a rebuild of the same
 * version (a new one may migrate its database, and there is no way back from that here). The local embedder: only for
 * the same Python, which must be the core's. */
function memoryUpdate(o: { layout: BuiltinLayout; lock: EngineLock; platform?: { platform: string; arch: string } }, kind: MemoryKind): { ref: PackRef; old: string } | null {
  const plat = o.platform ?? { platform: process.platform, arch: process.arch }
  const ref = packFor(o.lock, kind, plat.platform, plat.arch)
  const s = readState(o.layout)
  const old = kind === 'memory' ? s.memory.active : s.memoryLocal.active
  if (!ref || !old || ref.id === old) return null
  try {
    const m = readPackManifest(o.layout.runtime(old))
    const same = kind === 'memory' ? m.hindsight?.version === o.lock.hindsight.version : m.local?.python === o.lock.python.hermes
    return same ? { ref, old } : null
  } catch {
    return null
  }
}

/** At launch, before anything starts: the pinned memory packs that were downloaded and self-tested take over. True when one did. */
export function switchMemoryPack(o: { layout: BuiltinLayout; lock: EngineLock; platform?: { platform: string; arch: string } }): boolean {
  let switched = false
  for (const kind of MEMORY_KINDS) {
    const u = memoryUpdate(o, kind)
    if (!u || !installed(o.layout, u.ref.id)) continue
    editState(o.layout, (s) => (kind === 'memory' ? { ...s, memory: { active: u.ref.id } } : { ...s, memoryLocal: { active: u.ref.id } }))
    dropUnreferencedPack(o.layout, u.old)
    switched = true
  }
  return switched
}

/** Downloads the newer pinned memory packs in the background, for who has them; they take over at the next launch. */
export async function prefetchMemory(o: {
  layout: BuiltinLayout
  lock: EngineLock
  install: (ref: PackRef, kind: PackKind) => Promise<{ packId: string }>
  platform?: { platform: string; arch: string }
}): Promise<boolean> {
  let ran = false
  for (const kind of MEMORY_KINDS) {
    const u = memoryUpdate(o, kind)
    if (!u || installed(o.layout, u.ref.id)) continue
    await o.install(u.ref, kind)
    ran = true
  }
  return ran
}

// Background pack downloads run one after the other: the packs are hundreds of megabytes, and the launch and an app
// update may want the same one.
let queue: Promise<unknown> = Promise.resolve()
function inTurn<T>(run: () => Promise<T>): Promise<T> {
  const p = queue.then(run)
  queue = p.catch(() => undefined)
  return p
}

/**
 * The packs a downloaded app update pins (`lock`: the engine.lock.json inside its DMG), fetched while the old app still
 * runs: the new app finds them at its first launch and switches right then, so one restart is enough. Nothing is
 * switched here. Throws when a download fails; the new app then fetches the rest itself.
 */
export async function prefetchForUpdate(o: {
  layout: BuiltinLayout
  lock: EngineLock
  install: (ref: PackRef, kind: PackKind) => Promise<{ packId: string }>
  platform?: { platform: string; arch: string }
}): Promise<boolean> {
  return inTurn(async () => {
    const core = await prefetchPinned(o)
    return (await prefetchMemory(o)) || core
  })
}

/** The production install for prefetchPinned, prefetchMemory and prefetchForUpdate: the verified pack install, without switching the active pack. */
export function upgradeInstall(layout: BuiltinLayout, signal?: AbortSignal, onProgress?: InstallOptions['onProgress']): (ref: PackRef, kind: PackKind) => Promise<{ packId: string }> {
  return (ref, kind) =>
    installPack({
      layout, ref, kind,
      fetch: engineFetch(),
      publicKey: ENGINE_RELEASE_PUBLIC_KEY,
      selfTest: defaultSelfTest,
      signal,
      activate: false,
      onProgress,
      retry: DOWNLOAD_RETRY
    })
}

/** Runs an update when nothing is in its way. Null, with nothing done, when the signal came first. */
export type Alone = <T>(update: () => Promise<T>, signal?: AbortSignal) => Promise<T | null>

/**
 * The launch (and manual retry) sequence in production: upgrade or resume, start the engine on whatever pack is
 * active, then download a new pinned pack in the background (stall timeout in the download). A manual retry first
 * clears the failed target and applies a pack downloaded meanwhile. `onWaiting`: a pack downloaded after the launch now
 * waits for the next one.
 */
export async function runEngineUpgrade(engine: Engine, o: { layout: BuiltinLayout; lock: EngineLock; signal: AbortSignal; manual?: boolean; alone?: Alone; onWaiting?: () => void }): Promise<UpgradeResult> {
  const upgrade = async (): Promise<UpgradeResult> => {
    const update = () => {
      // Only at launch: a manual retry finds the engine, and Hindsight, running.
      if (!o.manual && switchMemoryPack(o)) console.log('Engine upgrade: new memory pack')
      return upgradeAtLaunch({ layout: o.layout, lock: o.lock, engine, signal: o.signal })
    }
    return o.alone ? ((await o.alone(update, o.signal)) ?? 'skipped') : update()
  }
  if (o.manual) clearUpgradeFailure(o.layout)
  let r: UpgradeResult = 'skipped'
  try {
    // The engine stands still during the backup and the switch: it is on its way up all the same (readiness.ts).
    r = await trackEngineInstall(upgrade())
    if (r !== 'none' && r !== 'skipped' && r !== 'download') console.log(`Engine upgrade: ${r}`)
  } catch (e) {
    console.error('Engine upgrade failed:', e instanceof Error ? e.message : e)
  }
  if (o.signal.aborted) return r
  await engine.start()
  let waiting = false
  const fetchCore = async (): Promise<void> => {
    if (r !== 'download') return
    const ran = await prefetchPinned({ layout: o.layout, lock: o.lock, install: upgradeInstall(o.layout, o.signal) })
    // A manual retry applies right away; at launch the new pack waits for the next launch.
    if (ran && o.manual && !o.signal.aborted) await upgrade()
    else if (ran) waiting = true
  }
  const failed = (e: unknown) => console.error('Engine pack download failed:', e instanceof Error ? e.message : e)
  void inTurn(async () => {
    await fetchCore().catch(failed)
    if (!o.signal.aborted && (await prefetchMemory({ layout: o.layout, lock: o.lock, install: upgradeInstall(o.layout, o.signal) }))) waiting = true
  })
    .catch(failed)
    .then(() => {
      if (waiting && !o.signal.aborted) o.onWaiting?.()
    })
  return r
}
