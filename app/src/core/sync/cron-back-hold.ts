import fs from 'node:fs'
import { join } from 'node:path'
import { missedGraceMs } from './cron-missed'
import { nissoProfileHome } from '../move/nisso'

/**
 * B7: a machine back from being away (the VPS stopped or rebooted) must not run, at its gateway's first tick, a run the
 * owner may have handled on the other machine meanwhile: moved the job there (from its menu, at any time), or run it
 * there once (from the Needs you item, or "Run now"). The engine's own rule would: a recurring job whose run time passed
 * runs once late, or once as a catch-up.
 *
 * "Away" is the engine's own sign: its gateway ticker stamps `<cron dir>/ticker_heartbeat` (`<epoch> <pid>`) every tick
 * (60 s). Silent for AWAY_MS (the other machine's handover wait: before it ends, the other machine does not run a job
 * moved to it) or more, or never stamped: away. Then, before the gateway starts (its ExecStartPre, `brain-cli cron
 * hold-missed`), every running recurring job that is due is paused the way the engine pauses one, with BACK_HOLD_REASON,
 * its run time kept. A job whose own grace is shorter (the other machine offers its missed run sooner) counts its grace
 * instead. A normal restart (the ticker beat within the wait) holds nothing: no delay.
 *
 * The brain's gate takes such a job over as one it holds, waits HANDOVER_WAIT_MS for the other machine, and then resumes
 * it: the engine keeps a passed run time due on resume, so its own late / catch-up rule runs it once, unless the other
 * machine ran it since. A hold the brain never released (STALE_HOLD_MS) is resumed by the next start, as the engine would.
 * Nothing of the engine changes: the pause, the kept run time, the lock and the resume rule are the engine's own.
 */
export const BACK_HOLD_REASON = 'nisso: back after being away, waits for the other machine'
/** As HANDOVER_WAIT_MS (`cron-sync.ts`, which imports this file). */
export const AWAY_MS = 3 * 60_000
/** A hold older than this was never released by the brain: the next start resumes it. */
export const STALE_HOLD_MS = 30 * 60_000
/** The whole step, well under systemd's start timeout (90 s): what is left after it keeps the engine's own rule. */
export const HOLD_BUDGET_MS = 20_000
const LOCK_WAIT_S = 10

export const isBackHeld = (job: Record<string, unknown>): boolean => job.paused_reason === BACK_HOLD_REASON && job.enabled === false

const RECURRING = new Set(['cron', 'interval'])
const parse = (v: unknown): number | null => {
  const t = typeof v === 'string' ? Date.parse(v) : NaN
  return Number.isFinite(t) ? t : null
}

/** The run the engine would fire first: its run time, or the slot it took off the schedule and never claimed. */
export function firstDue(job: Record<string, unknown>): number | null {
  const times = [parse(job.next_run_at), parse((job.pending_slot as { scheduled_at?: unknown } | null | undefined)?.scheduled_at)].filter((t): t is number => t !== null)
  return times.length ? Math.min(...times) : null
}

const running = (j: Record<string, unknown>): boolean => j.enabled !== false && j.state !== 'paused' && !j.paused_at

/** Since when the bot's gateway ticker has been silent (ms); Infinity: it never ticked, or the stamp cannot be read. */
function silentFor(dir: string, now: number): number {
  try {
    const at = Number(fs.readFileSync(join(dir, 'ticker_heartbeat'), 'utf8').trim().split(/\s+/)[0]) * 1000
    return Number.isFinite(at) ? Math.max(0, now - at) : Infinity
  } catch {
    return Infinity
  }
}

/** Runs `fn` with the engine's cron lock of one bot (`<cron dir>/.jobs.lock`, the engine's flock) held, waiting `waitSec` at most. */
export type CronLock = <T>(cronDir: string, fn: () => T | Promise<T>, waitSec: number) => Promise<T>

/** As the engine saves jobs.json: a whole new file, synced, then renamed over the old one, then the dir synced. */
function writeSynced(file: string, text: string, sync: (what: 'file' | 'dir') => void): void {
  const tmp = `${file}.nisso-${process.pid}.tmp`
  const fd = fs.openSync(tmp, 'w', fs.statSync(file).mode & 0o777)
  try {
    fs.writeSync(fd, text)
    fs.fsyncSync(fd)
    sync('file')
  } finally {
    fs.closeSync(fd)
  }
  fs.renameSync(tmp, file)
  const dir = fs.openSync(join(file, '..'), 'r')
  try {
    fs.fsyncSync(dir)
    sync('dir')
  } finally {
    fs.closeSync(dir)
  }
}

export async function holdMissedAtStart(o: {
  home: string
  profiles: string[]
  now: number
  lock: CronLock
  log(m: string): void
  /** The step's budget (default HOLD_BUDGET_MS), on `clock` (default Date.now). */
  budgetMs?: number
  clock?: () => number
  /** Told after each fsync (tests). */
  fsync?: (what: 'file' | 'dir') => void
  /** The two machines do not sync (any more): nothing is held, and every hold left is resumed now (nobody else will). */
  holdNone?: boolean
  /**
   * B9: a job's last known home (the sync's state on this machine, `localHomeOf`; null: unknown). A stale hold of a job
   * whose home is another machine is not released: that machine runs it.
   */
  homeOf?: (profile: string, id: string) => 'mac' | 'vps' | null
  /** This machine, as a job's home says (default 'vps': the start step runs there). */
  self?: 'mac' | 'vps'
  /**
   * N-R7: when the brain last saved its sync state (null: never). Given, a stale hold is released only when that is after
   * the hold was made: before, the homes here may be behind a move made in the last outage (the brain takes it over).
   */
  stateSavedAt?: number | null
}): Promise<{ held: number; released: number }> {
  const clock = o.clock ?? Date.now
  const deadline = clock() + (o.budgetMs ?? HOLD_BUDGET_MS)
  let held = 0
  let released = 0
  let skipped = 0
  for (const profile of o.profiles) {
    try {
      const dir = join(nissoProfileHome(o.home, profile), 'cron')
      const file = join(dir, 'jobs.json')
      if (!fs.existsSync(file)) continue
      const left = Math.floor((deadline - clock()) / 1000)
      if (left < 2) {
        skipped++
        continue
      }
      const away = silentFor(dir, o.now)
      const what = (job: Record<string, unknown>): 'hold' | 'release' | 'stale' | null => {
        if (!job || typeof job !== 'object') return null
        // The backstop: a hold the brain never released is resumed as the engine resumes (run time kept).
        if (isBackHeld(job)) {
          if (o.holdNone) return 'release'
          const at = parse(job.paused_at)
          if (at === null || o.now - at < STALE_HOLD_MS) return null
          if (o.stateSavedAt !== undefined && (o.stateSavedAt === null || o.stateSavedAt <= at)) return null
          // Moved away meanwhile (B9): the other machine runs it; left held (the gate makes the pause the sync's own).
          const home = o.homeOf?.(profile, String(job.id)) ?? null
          return home !== null && home !== (o.self ?? 'vps') ? null : 'stale'
        }
        if (o.holdNone || !running(job) || !RECURRING.has(String((job.schedule as { kind?: unknown } | null)?.kind))) return null
        const due = firstDue(job)
        const grace = missedGraceMs(typeof job.grace_minutes === 'number' ? job.grace_minutes : null)
        return due === null || due > o.now || away < Math.min(AWAY_MS, grace) ? null : 'hold'
      }
      const jobsIn = (): Record<string, unknown>[] | null => {
        const data = JSON.parse(fs.readFileSync(file, 'utf8')) as { jobs?: unknown }
        return Array.isArray(data.jobs) ? (data.jobs as Record<string, unknown>[]) : null
      }
      // Nothing to do (a normal restart): no lock taken, no wait.
      if (!(jobsIn() ?? []).some((j) => what(j) !== null)) continue
      const r = await o.lock(
        dir,
        () => {
          const data = JSON.parse(fs.readFileSync(file, 'utf8')) as { jobs?: unknown }
          if (!Array.isArray(data.jobs)) return { held: 0, released: 0 }
          let h = 0
          let rel = 0
          for (const job of data.jobs as Record<string, unknown>[]) {
            const act = what(job)
            if (act === 'release' || act === 'stale') {
              // A stale hold (B9): a passed run time goes first, so the engine computes the next one from now and does
              // not fire an old slot at once (its owner may have handled it long ago).
              const due = firstDue(job)
              if (act === 'stale' && due !== null && due <= o.now) {
                delete job.next_run_at
                delete job.pending_slot
              }
              Object.assign(job, { enabled: true, state: 'scheduled', paused_at: null, paused_reason: null })
              rel++
            }
            if (act !== 'hold') continue
            // As the engine restores a slot it never claimed: the slot is the run time again (a pause drops the stamp).
            const slot = parse((job.pending_slot as { scheduled_at?: unknown } | null | undefined)?.scheduled_at)
            if (slot !== null) {
              const next = parse(job.next_run_at)
              if (next === null || slot < next) job.next_run_at = (job.pending_slot as { scheduled_at: string }).scheduled_at
              delete job.pending_slot
            }
            Object.assign(job, { enabled: false, state: 'paused', paused_at: new Date(o.now).toISOString(), paused_reason: BACK_HOLD_REASON })
            h++
          }
          if (h || rel) writeSynced(file, JSON.stringify(data, null, 2), o.fsync ?? (() => undefined))
          return { held: h, released: rel }
        },
        Math.min(LOCK_WAIT_S, left)
      )
      held += r.held
      released += r.released
    } catch (e) {
      // A bad name, an unreadable file, a lock held elsewhere: the engine's own rule for this bot, as before. The
      // others go on. Counts only, never a job's text.
      o.log(`cron hold-missed: a bot left as it is (${e instanceof Error ? e.name : 'error'})`)
    }
  }
  if (skipped) o.log(`cron hold-missed: out of time, ${skipped} bot(s) left to the engine`)
  if (held) o.log(`cron hold-missed: ${held} job(s) wait for the other machine before their missed run`)
  if (released) o.log(`cron hold-missed: ${released} job(s) held too long were resumed`)
  return { held, released }
}

/** The jobs the start step holds now, over the bots (for the brain's start log). */
export function countBackHolds(home: string, profiles: string[]): number {
  let n = 0
  for (const profile of profiles) {
    try {
      const data = JSON.parse(fs.readFileSync(join(nissoProfileHome(home, profile), 'cron', 'jobs.json'), 'utf8')) as { jobs?: unknown }
      if (Array.isArray(data.jobs)) n += (data.jobs as Record<string, unknown>[]).filter((j) => j && isBackHeld(j)).length
    } catch {
      /* no jobs, or not readable: none counted */
    }
  }
  return n
}

/**
 * The brain is up but its sync side is not (not paired any more, or its setup failed): nobody will release what the start
 * step held. Resumed in jobs.json under the engine's lock, as the step resumes a stale hold (run time kept: the engine's
 * own late / catch-up rule). Re-read under the lock: a job the owner paused meanwhile (the engine's pause, its own
 * reason) is no longer held by the step and stays paused (N-R2). `left`: holds in bots that could not be locked or read.
 */
export async function releaseBackHolds(o: { home: string; profiles: string[]; lock: CronLock; log(m: string): void }): Promise<{ released: number; left: number }> {
  let released = 0
  let left = 0
  for (const profile of o.profiles) {
    const here = countBackHolds(o.home, [profile])
    if (!here) continue
    try {
      const dir = join(nissoProfileHome(o.home, profile), 'cron')
      const file = join(dir, 'jobs.json')
      released += await o.lock(
        dir,
        () => {
          const data = JSON.parse(fs.readFileSync(file, 'utf8')) as { jobs?: unknown }
          if (!Array.isArray(data.jobs)) return 0
          let n = 0
          for (const job of data.jobs as Record<string, unknown>[]) {
            if (!job || !isBackHeld(job)) continue
            Object.assign(job, { enabled: true, state: 'scheduled', paused_at: null, paused_reason: null })
            n++
          }
          if (n) writeSynced(file, JSON.stringify(data, null, 2), () => undefined)
          return n
        },
        LOCK_WAIT_S
      )
    } catch {
      left += here
    }
  }
  if (released || left) o.log(`cron: ${released} job(s) held at the start resumed, ${left} left for the next try`)
  return { released, left }
}

/**
 * The other machine ran a held job's missed run: its run time goes, under the engine's lock, while it is still held (a
 * pause the engine keeps). `resume_job` then computes the next one from now. The engine recomputes no run time of a
 * paused job on a schedule update (`_apply_schedule_update`), and resumed first, a tick would fire the run again.
 * False when the job is no longer held by the start step (the owner paused it, or it is gone): left as it is.
 */
export async function dropHeldRunTime(o: { home: string; profile: string; id: string; lock: CronLock; fsync?: (what: 'file' | 'dir') => void }): Promise<boolean> {
  const dir = join(nissoProfileHome(o.home, o.profile), 'cron')
  const file = join(dir, 'jobs.json')
  return o.lock(
    dir,
    () => {
      const data = JSON.parse(fs.readFileSync(file, 'utf8')) as { jobs?: unknown }
      const job = Array.isArray(data.jobs) ? (data.jobs as Record<string, unknown>[]).find((j) => j && j.id === o.id) : undefined
      if (!job || !isBackHeld(job)) return false
      delete job.next_run_at
      delete job.pending_slot
      writeSynced(file, JSON.stringify(data, null, 2), o.fsync ?? (() => undefined))
      return true
    },
    LOCK_WAIT_S
  )
}
