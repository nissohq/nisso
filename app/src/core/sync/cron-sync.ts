import fs from 'node:fs'
import { join } from 'node:path'
import { nextOccurrences } from '../../renderer/cron/cronExpr'
import { EngineHttpError } from '../../main/engine-api/http'
import { updateCronJob } from '../cron-update'
import { nissoProfileHome } from '../move/nisso'
import { LocalizedError } from '../../shared/i18n/errors'
import { missedRuns, type HeldJob, type MissedWatch } from './cron-missed'
import { readConfigState } from './config-sync'
import { firstDue, isBackHeld } from './cron-back-hold'

/**
 * Scheduled jobs on two machines (spec 2026-12-12 §16.6, phase 3). One job list on both machines: each job's
 * definition is a doc `bot/<profile>/cron/<uid>.json` (never the whole jobs.json: its run state stays local). The owner's
 * pause is part of the definition and always wins.
 *
 * Each job runs on its home (spec 2026-12-18 "A job's home"): `home` and `homeEpoch` in its doc, app-side only (never
 * sent to the engine). A job made here gets this machine; a job with no home yet gets one from the machine that runs it
 * by the old rule (the selected one), or, when the selected one cannot hold it, the machine that does. The other
 * machine holds the job paused with a pause of its own (remembered here, never shown as the owner's). A doc without a
 * home (from a machine not updated yet) follows the old rule: only the selected machine runs it.
 *
 * A handover (a job's home changed, or the selection for a job without one): the new machine waits for the old one's
 * last-run note (`cronrun.json`, written when it gave the jobs up; `gave` per job with its home epoch) or for
 * HANDOVER_WAIT_MS, then resumes the job with its next run computed from now. Missed runs are not caught up, except a
 * job whose last run (on either machine) is older than one full interval: it runs once.
 *
 * A move (spec 2026-12-18 "Moving a job") writes the new home one epoch up; the handover above does the rest. A doc whose
 * home is this machine for a job it never had is made paused and released by the same wait.
 *
 * Back after being away (B7, `cron-back-hold.ts`): a job the gateway's start step held for its missed run is taken
 * over as one this sync holds, for HANDOVER_WAIT_MS from that start (the other machine may move it, or run it there
 * once). Then it is resumed with its run time kept (the engine runs it once late), or from now when the other machine
 * published a run at or after it.
 *
 * Two homes at the same epoch (both machines stamped a home-less job during an online switch, or moved it at once): the
 * lexically smaller machine name wins (`'mac' < 'vps'`, so the Mac). Both machines reach the same answer from the same two.
 */

/** The definition fields (the engine's dashboard-updatable set without `enabled`, which is the pause). */
export const CRON_DEF_FIELDS = [
  'name', 'prompt', 'schedule', 'deliver', 'failure_deliver', 'skills', 'skill', 'repeat', 'model', 'provider', 'base_url',
  'reasoning_effort', 'pinned', 'script', 'monitor_script', 'monitor_url', 'interpreter', 'context_from', 'enabled_toolsets',
  'attach_to_session', 'workdir', 'no_agent', 'timezone', 'grace_minutes', 'catch_up', 'wrap_response'
] as const
/** What `POST /api/cron/jobs` takes; the other definition fields follow with a PUT. */
const CREATE_FIELDS = new Set([
  'prompt', 'schedule', 'name', 'deliver', 'repeat', 'skills', 'model', 'provider', 'base_url', 'script', 'context_from',
  'enabled_toolsets', 'workdir', 'no_agent', 'timezone', 'grace_minutes', 'catch_up', 'wrap_response'
])
export const CRON_DOC = /^cron\/([A-Za-z0-9_-]{1,64})\.json$/
export const CRONRUN_DOC = 'cronrun.json'
/**
 * Each machine's last run per job it runs (spec 2026-12-18 decision 3), one doc per machine and bot, written only by that
 * machine and sent on as it came by the other: `{ by, runs: { <uid>: ms } }`. App-side only, never sent to an engine.
 */
export const CRONLAST_DOC = /^cronlast-(mac|vps)\.json$/
const cronLastDoc = (m: Machine) => `cronlast-${m}.json`
/** How long a run here once waits for the engine's answer (it runs the whole job inside the request). */
export const TRIGGER_WAIT_MS = 3000
export const HANDOVER_WAIT_MS = 3 * 60_000
/** A folder or script that was missing may be there by now. */
export const REFUSED_RETRY_MS = 60 * 60_000

export type Machine = 'mac' | 'vps'
/** `home` and `homeEpoch` (raised by every move) are the app's: stripped before every engine call, like `paused`. */
export type CronDef = Record<string, unknown> & { schedule: string; paused: boolean; home?: Machine; homeEpoch?: number }
const isMachine = (v: unknown): v is Machine => v === 'mac' || v === 'vps'
/** An incoming home replaces the known one: a later move, or the same epoch and the smaller name (the tie-break). */
export const homeWins = (got: { home: Machine; epoch: number }, known: { home: Machine; epoch: number } | undefined): boolean =>
  !known || got.epoch > known.epoch || (got.epoch === known.epoch && got.home !== known.home && got.home < known.home)
const sortedKeys = (o: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)))

/** The engine's schedule object back to the text its API takes. */
export function scheduleText(s: unknown): string {
  if (typeof s === 'string') return s
  const o = (s ?? {}) as { kind?: string; expr?: string; minutes?: number; run_at?: string; display?: string }
  if (o.kind === 'cron' && o.expr) return o.expr
  if (o.kind === 'interval' && typeof o.minutes === 'number') return `every ${o.minutes}m`
  if (o.kind === 'once' && o.run_at) return o.run_at
  return o.expr ?? o.display ?? ''
}

/** A job's interval (ms) for the catch-up rule; null for a one-shot or an unreadable schedule. */
export function intervalMs(schedule: string, from = new Date()): number | null {
  const every = /^every (\d+)m$/.exec(schedule)
  if (every) return Number(every[1]) * 60_000
  if (schedule.trim().split(/\s+/).length < 5) return null
  const [a, b] = nextOccurrences(schedule, from, 2)
  return a && b ? b.getTime() - a.getTime() : null
}

const runnable = (j: Record<string, unknown>): boolean => j.enabled !== false && j.state !== 'paused' && !j.paused_at

/**
 * Asking again at once would not change it. A 500 counts: the engine answers, and fails on this very job. Thrown, it would
 * stop every pass at this job, and nothing of the bots would come over any more; refused, only this job waits (`retry`).
 */
const isRefusal = (e: unknown): boolean => e instanceof EngineHttpError && (e.status === 400 || e.status === 422 || e.status === 500)

/** The canonical definition of a job as it is on disk (sorted keys, so the hash does not move by itself). */
export function jobDef(job: Record<string, unknown>, ownerPaused: boolean): CronDef {
  const def: Record<string, unknown> = {}
  for (const f of CRON_DEF_FIELDS) {
    if (!(f in job) || job[f] === undefined) continue
    if (f === 'schedule') def.schedule = scheduleText(job.schedule)
    else if (f === 'repeat') def.repeat = (job.repeat as { times?: unknown } | null)?.times ?? null
    else def[f] = job[f]
  }
  def.paused = ownerPaused
  return sortedKeys(def) as CronDef
}

const toMs = (v: unknown): number | null => {
  if (typeof v === 'number') return v > 1e12 ? v : v * 1000
  if (typeof v === 'string' && v) {
    const t = Date.parse(v)
    return Number.isFinite(t) ? t : null
  }
  return null
}

/** The engine's cron API for one machine (`?profile=`); ids are this machine's. */
export interface CronApi {
  create(profile: string, body: Record<string, unknown>): Promise<string>
  update(profile: string, id: string, updates: Record<string, unknown>): Promise<void>
  pause(profile: string, id: string): Promise<void>
  resume(profile: string, id: string): Promise<void>
  remove(profile: string, id: string): Promise<void>
  trigger(profile: string, id: string): Promise<void>
}

/**
 * Who runs the jobs by the old rule, from this machine's view (the switcher's selection at the last contact; `epoch`
 * null: never known). Only for jobs without a home: who gives them one, and who runs them until then.
 */
export interface Selection {
  self: boolean
  epoch: number | null
  /**
   * The other machine is on another version (its last hello was skewed, spec 2026-12-12 §12): it pauses its own gate,
   * so it keeps running what it ran. Jobs without a home stay as they are here: none gets a home by the selection, none
   * is paused or resumed for it. A job made here still gets this machine.
   */
  frozen?: boolean
  /**
   * The other machine speaks an older sync protocol (0.1.3, the Mac updated first): it runs every job by the selection
   * and knows no homes, and the sync between the two is paused. Here too, then: a job runs only if this machine is
   * selected, whatever its home (kept, not followed), and no job gets a home; that waits until both speak this
   * protocol (decision 1: then they stay where they run). Otherwise a job runs on both, or on neither.
   */
  older?: boolean
}

interface Refused {
  def: string
  here: string | null
  told?: boolean
}

export interface CronSyncEvents {
  /** This machine cannot hold the job as it is on the other one. Told once, until it is settled. */
  refused(profile: string, uid: string, name: string): void
  /** It can now, or the job changed or is gone. */
  settled(profile: string, uid: string): void
  /** A job moved here that this machine cannot hold: its home went back to the other machine. Told once per move. */
  moveFailed?(profile: string, uid: string, name: string): void
}

/** A machine's last-run note for one bot. `gave`: the jobs it holds paused for their home, with that home's epoch. */
interface RunNote {
  epoch: number | null
  by: string
  runs: Record<string, number>
  gave?: Record<string, number>
}

interface CronState {
  /** Per bot: the job's uid (its id on the machine that made it) → this machine's job id. */
  map: Record<string, Record<string, string>>
  /** `profile/localId` of jobs this sync paused (not the owner). */
  syncPaused: Record<string, true>
  /** `profile/uid` → the owner's pause, for jobs this sync holds paused. */
  owner: Record<string, boolean>
  /** Per bot: the last-run note this machine wrote when it gave jobs up. */
  runNote: Record<string, RunNote>
  /** Per bot: the other machine's last-run note. */
  remoteNote: Record<string, RunNote>
  /** `profile/uid` → the job's home and its epoch, as in its doc (or given here, and sent with it). */
  homes: Record<string, { home: Machine; epoch: number }>
  /**
   * `profile/uid` → a definition that this machine's engine refused (its folder or script is not here), as it came, and
   * the one that is here instead (null: no job). The scan shows the first, or the other machine would lose it. Also kept
   * while a job is made in two steps, or waits for its pause or resume. `told`: the owner has heard of it.
   */
  refused: Record<string, Refused>
  /** `profile/uid` → since when a job that is to run here waits for the other machine's note (per handover). */
  wait: Record<string, { handover: string; at: number }>
  /** `profile/uid` → the missed time of the job's open inbox item (spec 2026-12-18 decision 3). */
  missed: Record<string, number>
  /** `profile/uid` → the latest missed time the owner ran here once: never offered again. */
  missedDone: Record<string, number>
  /** When the other machine was last seen (kept: the Mac knows it only while the VPS answers). */
  homeSeen: number | null
  /** Per bot: the other machine's last-runs doc as it came (sent on as it is). */
  homeRuns: Record<string, string>
  /** `profile/uid` → since when a job held at this machine's start for its missed run waits (B7, `cron-back-hold.ts`). */
  backHold: Record<string, number>
}

const STATE = 'cron-state.json'
const EMPTY = (): CronState => ({ map: {}, syncPaused: {}, owner: {}, runNote: {}, remoteNote: {}, refused: {}, homes: {}, wait: {}, missed: {}, missedDone: {}, homeSeen: null, homeRuns: {}, backHold: {} })

/**
 * A job's last known home on this machine (B9, for the gateway's start step, before the brain runs): from the sync's
 * state, by this machine's job id; null when it has none (a job of the old rule, or never synced).
 */
export function localHomeOf(syncDir: string, _self: Machine): (profile: string, id: string) => Machine | null {
  const st = readCronState(syncDir)
  return (profile, id) => {
    const uid = Object.entries(st.map[profile] ?? {}).find(([, l]) => l === id)?.[0] ?? id
    return st.homes[`${profile}/${uid}`]?.home ?? null
  }
}

export function readCronState(syncDir: string): CronState {
  try {
    return { ...EMPTY(), ...(JSON.parse(fs.readFileSync(join(syncDir, STATE), 'utf8')) as Partial<CronState>) }
  } catch {
    return EMPTY()
  }
}

export function cronSync(o: {
  syncDir: string
  /** This machine's id; `selfName` is what it is ('mac' / 'vps'), as a job's home says. */
  self: string
  selfName: Machine
  home: () => string
  api: CronApi
  selected: () => Selection
  events?: CronSyncEvents
  now?: () => number
  log?: (m: string) => void
  /** How long a run here once waits for the engine's answer (default TRIGGER_WAIT_MS). */
  triggerWaitMs?: number
  /**
   * B7: drops the run time of a job the start step holds, under the engine's lock (`dropHeldRunTime`); false when it is
   * not held so any more. Only where the start step runs (the VPS); without it such a job is resumed with its run due.
   */
  dropRunTime?: (profile: string, id: string) => Promise<boolean>
}) {
  const now = o.now ?? Date.now
  const log = o.log ?? ((m: string) => console.info(`[sync] ${m}`))
  let st = readCronState(o.syncDir)
  let retriedAt: number | null = null
  const save = (s: CronState = st): void => {
    fs.mkdirSync(o.syncDir, { recursive: true, mode: 0o700 })
    const f = join(o.syncDir, STATE)
    fs.writeFileSync(`${f}.tmp`, JSON.stringify(s), { mode: 0o600 })
    fs.renameSync(`${f}.tmp`, f)
  }
  /**
   * What awaits the engine runs one at a time (the gate, a doc from the other machine, the retry, a move): each reads the
   * state at its start and saves it at its end, so two at once would act twice (two catch-up runs) or lose the other's
   * changes. `busy`: one runs now, and `st` is the newest state (the screens' calls read it, never replace it).
   */
  let tail: Promise<unknown> = Promise.resolve()
  let busy = false
  /**
   * Per bot: the jobs whose home this machine sent back (uid -> that epoch). The gate puts them in its next note (after
   * the pass, so the other machine's note that came in the same pass does not replace it) and has it pushed at once.
   * Not kept over a restart: the old home then resumes after the wait.
   */
  const backs: Record<string, Record<string, number>> = {}
  /** `profile/uid` of the owner's pauses made while a locked step runs: an undo of that step leaves them (N-R12). */
  const ownerSet = new Set<string>()
  const locked = <A extends unknown[], T>(f: (...a: A) => Promise<T>) => (...a: A): Promise<T> => {
    const run = tail.then(async () => {
      busy = true
      try {
        return await f(...a)
      } finally {
        busy = false
      }
    })
    tail = run.catch(() => undefined)
    return run
  }
  /** The state for a call from a screen: the one in hand while a locked step runs, else the one on disk. */
  const current = (): CronState => (busy ? st : readCronState(o.syncDir))
  const key = (profile: string, id: string) => `${profile}/${id}`
  const other: Machine = o.selfName === 'mac' ? 'vps' : 'mac'

  function readJobs(profile: string): Record<string, unknown>[] {
    return readJobsOrNull(profile) ?? []
  }
  function readJobsOrNull(profile: string): Record<string, unknown>[] | null {
    try {
      const data = JSON.parse(fs.readFileSync(join(nissoProfileHome(o.home(), profile), 'cron', 'jobs.json'), 'utf8')) as { jobs?: unknown }
      return Array.isArray(data.jobs) ? (data.jobs as Record<string, unknown>[]).filter((j) => j && typeof j.id === 'string') : []
    } catch (e) {
      // No jobs file yet is an empty list; a file that cannot be read is unknown.
      return (e as NodeJS.ErrnoException).code === 'ENOENT' && !st.map[profile] ? [] : null
    }
  }
  const uidOf = (profile: string, id: string): string => Object.entries(st.map[profile] ?? {}).find(([, l]) => l === id)?.[0] ?? id
  const localOf = (profile: string, uid: string): string | null => {
    const m = st.map[profile]?.[uid]
    if (m) return m
    return readJobs(profile).some((j) => j.id === uid) ? uid : null
  }
  const ownerPausedOf = (profile: string, job: Record<string, unknown>): boolean =>
    st.syncPaused[key(profile, job.id as string)] ? (st.owner[key(profile, uidOf(profile, job.id as string))] ?? false) : !isBackHeld(job) && !runnable(job)
  /**
   * A job the gateway's start step held for its missed run (B7): from now on held by this sync, not by the owner. True
   * when taken over now (the caller saves).
   */
  const adoptBackHold = (profile: string, job: Record<string, unknown>): boolean => {
    const id = job.id as string
    if (!isBackHeld(job) || st.syncPaused[key(profile, id)]) return false
    const k = key(profile, uidOf(profile, id))
    st.syncPaused[key(profile, id)] = true
    st.owner[k] = false
    const at = typeof job.paused_at === 'string' ? Date.parse(job.paused_at) : NaN
    st.backHold[k] = Number.isFinite(at) ? at : now()
    return true
  }
  /** The other machine's published last run per job of this bot (its `cronlast-<machine>.json`). */
  const publishedRuns = (profile: string): Record<string, number> => {
    try {
      const doc = JSON.parse(st.homeRuns[profile] ?? '{}') as { runs?: Record<string, unknown> }
      return Object.fromEntries(Object.entries(doc.runs ?? {}).filter((e): e is [string, number] => typeof e[1] === 'number'))
    } catch {
      return {}
    }
  }

  const defOf = (profile: string, job: Record<string, unknown>): string => JSON.stringify(jobDef(job, ownerPausedOf(profile, job)))

  /** The doc as it goes out: with the job's home, when it has one. */
  function withHome(profile: string, uid: string, def: string): string {
    const h = st.homes[key(profile, uid)]
    if (!h) return def
    const d = JSON.parse(def) as CronDef
    if (d.home === h.home && d.homeEpoch === h.epoch) return def
    return JSON.stringify(sortedKeys({ ...d, home: h.home, homeEpoch: h.epoch }))
  }
  /** Made on this machine and not taken from the other one: its uid is its id here, and the sync does not hold it. */
  const madeHere = (profile: string, id: string, uid: string): boolean => uid === id && !st.syncPaused[key(profile, id)]
  /** The hub has this job's doc (the config sync sent it and it was taken): the other machine can have it too. */
  const hubHas = (profile: string, uid: string): boolean => {
    const d = readConfigState(o.syncDir).docs[`bot/${profile}/cron/${uid}.json`]
    return !!d && d.rev > 0 && d.sha256 !== 'unsent'
  }
  /** The job runs here: its home is this machine, or it has none and this machine is selected (the old rule). */
  const runsHere = (profile: string, uid: string, sel: Selection): boolean => {
    // The old rule, but a job made here that the hub never got (made in the window): the old machine cannot run it.
    if (sel.older) return sel.self || (localOf(profile, uid) === uid && !st.syncPaused[key(profile, uid)] && !hubHas(profile, uid))
    const h = st.homes[key(profile, uid)]
    return h ? h.home === o.selfName : sel.self
  }

  /** What was refused, unless the job was changed here since: then that counts again. `def`: the job that is here. */
  function stillRefused(profile: string, uid: string, def: string | null): Refused | null {
    const k = key(profile, uid)
    const refused = st.refused[k]
    if (!refused || refused.here === def) return refused ?? null
    if (!refused.here || !def) return null
    const job = JSON.parse(def) as CronDef
    if (JSON.stringify({ ...(JSON.parse(refused.here) as CronDef), paused: job.paused }) !== def) return null
    // Only paused or resumed here: that belongs to the job as it is on the other machine, and must not undo its edit.
    st.refused[k] = { ...refused, def: JSON.stringify({ ...(JSON.parse(refused.def) as CronDef), paused: job.paused }), here: def }
    save()
    return st.refused[k]
  }

  /** The bot's cron docs as they are now (for the config sync's scan). */
  function virtualDocs(profile: string): { rel: string; content: Buffer }[] | null {
    if (!busy) st = readCronState(o.syncDir)
    const jobs = readJobsOrNull(profile)
    if (jobs === null) return null
    const out: { rel: string; content: Buffer }[] = []
    const put = (uid: string, def: string) => out.push({ rel: `cron/${uid}.json`, content: Buffer.from(def) })
    const here = new Set<string>()
    let homed = false
    for (const job of jobs) {
      const uid = uidOf(profile, job.id as string)
      if (!CRON_DOC.test(`cron/${uid}.json`)) continue
      // Made here (decision 2): its home goes out with its first doc, never a doc without one (the other machine would
      // take it for a job of the old rule and could run it too).
      if (madeHere(profile, job.id as string, uid) && !st.homes[key(profile, uid)]) {
        st.homes[key(profile, uid)] = { home: o.selfName, epoch: 0 }
        homed = true
      }
      const def = defOf(profile, job)
      here.add(uid)
      put(uid, withHome(profile, uid, stillRefused(profile, uid, def)?.def ?? def))
    }
    for (const [k, refused] of Object.entries(st.refused)) {
      const uid = k.slice(profile.length + 1)
      if (k === key(profile, uid) && refused.here === null && !here.has(uid)) put(uid, withHome(profile, uid, refused.def))
    }
    if (homed) save()
    const note = st.runNote[profile]
    if (note) out.push({ rel: CRONRUN_DOC, content: Buffer.from(JSON.stringify(note)) })
    // The last run of each job that runs here, for the other machine's missed runs; its own doc as it came.
    const runs: Record<string, number> = {}
    for (const job of jobs) {
      const uid = uidOf(profile, job.id as string)
      const last = toMs(job.last_run_at)
      // A job held here for the other machine too, when it ran here (run here once): the other machine, back after being
      // away, must not run that missed run again (B7).
      const mine = st.homes[key(profile, uid)]?.home === o.selfName || !!st.syncPaused[key(profile, job.id as string)]
      if (last && mine && here.has(uid)) runs[uid] = last
    }
    if (Object.keys(runs).length) out.push({ rel: cronLastDoc(o.selfName), content: Buffer.from(JSON.stringify({ by: o.selfName, runs: sortedKeys(runs) })) })
    const theirs = st.homeRuns[profile]
    if (theirs) out.push({ rel: cronLastDoc(other), content: Buffer.from(theirs) })
    return out
  }

  /** A definition from the other machine (null: deleted there). */
  async function writeVirtualNow(profile: string, rel: string, content: Buffer | null): Promise<void> {
    st = readCronState(o.syncDir)
    if (rel === CRONRUN_DOC) {
      if (content) {
        const note = JSON.parse(content.toString('utf8')) as RunNote
        if (note.by !== o.self) st.remoteNote[profile] = note
        // The doc holds one note, the newest: this machine sends it on as it came, not an older one of its own (the two
        // machines would take turns with theirs). Its next one replaces it when it gives a job up.
        st.runNote[profile] = note
      }
      save()
      return
    }
    const lastOf = CRONLAST_DOC.exec(rel)?.[1]
    if (lastOf) {
      // This machine's own comes back as it sent it: nothing to keep.
      if (lastOf === o.selfName) return
      if (content) st.homeRuns[profile] = content.toString('utf8')
      else delete st.homeRuns[profile]
      save()
      return
    }
    const uid = CRON_DOC.exec(rel)?.[1]
    if (!uid) return
    const local = localOf(profile, uid)
    const was = st.refused[key(profile, uid)]
    const settled = () => {
      delete st.refused[key(profile, uid)]
      save()
      if (was?.told) o.events?.settled(profile, uid)
    }
    if (!content) {
      if (local) {
        await o.api.remove(profile, local).catch(() => undefined)
        delete st.syncPaused[key(profile, local)]
      }
      if (st.map[profile]) delete st.map[profile][uid]
      delete st.owner[key(profile, uid)]
      delete st.homes[key(profile, uid)]
      delete st.wait[key(profile, uid)]
      delete st.missed[key(profile, uid)]
      delete st.missedDone[key(profile, uid)]
      settled()
      return
    }
    const def = JSON.parse(content.toString('utf8')) as CronDef
    // The home is the app's: never sent to the engine. A doc without one (a machine not updated yet) keeps the one here.
    const { paused, home, homeEpoch, ...fields } = def
    const known = st.homes[key(profile, uid)]
    const epoch = typeof homeEpoch === 'number' && Number.isFinite(homeEpoch) ? homeEpoch : 0
    // This doc moves the job here: a later epoch, from the other machine. Without a known home (this machine never saw
    // the job) any epoch above 0 is a move: only a move or a send-back raises it, and each changes the home, so the home
    // at the epoch before was the other machine. Epoch 0 is where it was made (or given by the old rule): not a move.
    const movedHere = isMachine(home) && home === o.selfName && (known ? known.home !== o.selfName && epoch > known.epoch : epoch > 0)
    if (isMachine(home) && homeWins({ home, epoch }, known)) {
      st.homes[key(profile, uid)] = { home, epoch }
      save()
    }
    const here = runsHere(profile, uid, o.selected())
    /** `quiet`: the owner hears of it otherwise (a failed move), not as a job this machine cannot hold. */
    const refuse = (here: string | null, quiet = false) => {
      log(`cron ${profile}/${uid}: this machine cannot hold the job as it is on the other one`)
      // Its home is the other machine: it need not run here, so the owner is not told (one told before is settled).
      const h = st.homes[key(profile, uid)]
      const elsewhere = !!h && h.home !== o.selfName
      st.refused[key(profile, uid)] = { def: content.toString('utf8'), here, told: !elsewhere }
      if (!elsewhere && !was?.told && !quiet) o.events?.refused(profile, uid, String(fields.name || uid))
      if (elsewhere && was?.told) o.events?.settled(profile, uid)
      save()
    }
    /**
     * Moved here, and this machine cannot hold it: the home goes back to the other machine, one epoch up; the next gate's
     * note says it is given up (the old home resumes it at once, not after the wait). The owner hears that the move failed.
     */
    const sendBack = () => {
      const back = { home: other, epoch: epoch + 1 }
      st.homes[key(profile, uid)] = back
      ;(backs[profile] ??= {})[uid] = back.epoch
      log(`cron ${profile}/${uid}: moved here but cannot be held here, back to ${other}`)
      o.events?.moveFailed?.(profile, uid, String(fields.name || uid))
    }
    /** The owner's pause as it came. Noted first: if the engine does not answer, the job as it is must not count as theirs. */
    const follow = async (id: string, job: Record<string, unknown> | undefined) => {
      st.refused[key(profile, uid)] = { def: content.toString('utf8'), here: job ? defOf(profile, job) : null, told: was?.told }
      save()
      await (paused ? o.api.pause(profile, id) : o.api.resume(profile, id))
    }
    if (!local) {
      const body: Record<string, unknown> = {}
      const rest: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(fields)) (CREATE_FIELDS.has(k) ? body : rest)[k] = v
      const isWhole = !Object.keys(rest).length
      // A job with a home here that this machine never had (it was moved here): held until the old home's note or the
      // wait, as every handover; the gate releases it.
      const held = !here || !!st.homes[key(profile, uid)]
      // Half a job could run otherwise than the owner meant: paused until the rest is in.
      body.paused = !held && isWhole ? paused : true
      let id: string
      try {
        id = await o.api.create(profile, body)
      } catch (e) {
        if (!isRefusal(e)) throw e
        if (movedHere) sendBack()
        return refuse(null, movedHere)
      }
      // Noted before the next step: what fails there comes again, and must find this job and not make another.
      ;(st.map[profile] ??= {})[uid] = id
      if (held) {
        st.syncPaused[key(profile, id)] = true
        st.owner[key(profile, uid)] = isWhole ? paused : true
      }
      if (isWhole) return settled()
      const half = readJobs(profile).find((j) => j.id === id)
      st.refused[key(profile, uid)] = { def: content.toString('utf8'), here: half ? defOf(profile, half) : null, told: was?.told }
      save()
      try {
        await o.api.update(profile, id, rest)
      } catch (e) {
        if (!isRefusal(e)) throw e
        await o.api.remove(profile, id)
        delete st.map[profile][uid]
        delete st.syncPaused[key(profile, id)]
        delete st.owner[key(profile, uid)]
        return refuse(null)
      }
      if (held) st.owner[key(profile, uid)] = paused
      else if (!paused) await follow(id, readJobs(profile).find((j) => j.id === id))
      return settled()
    }
    let isRefused = false
    try {
      await o.api.update(profile, local, fields)
    } catch (e) {
      if (!isRefusal(e)) throw e
      isRefused = true
    }
    const jobHere = () => readJobs(profile).find((j) => j.id === local)
    const job = jobHere()
    if (job) adoptBackHold(profile, job)
    // The owner's pause holds also for the old definition; a resume was meant for the new one.
    if (isRefused && !paused) return refuse(job ? defOf(profile, job) : null)
    if (st.syncPaused[key(profile, local)]) st.owner[key(profile, uid)] = paused
    else if (job && runnable(job) === paused) await follow(local, job)
    if (isRefused) refuse(defOf(profile, jobHere() ?? job ?? {}))
    else settled()
  }

  /**
   * Pauses or resumes each of this machine's jobs to match its home (after every config pass), and gives a home to the
   * jobs that have none yet. True when a doc or the last-run note changed: the caller pushes at once, so the other
   * machine need not wait for the next pass.
   */
  async function gate(profiles: string[]): Promise<boolean> {
    st = readCronState(o.syncDir)
    ownerSet.clear()
    const sel = o.selected()
    let changed = false
    let dirty = false
    let adopted = 0
    const unwait = (k: string): boolean => k in st.wait && delete st.wait[k]
    for (const profile of profiles) {
      const jobs = readJobsOrNull(profile)
      if (!jobs) continue
      // A home for each job without one: this machine, when it made the job (decision 2; normally given already when
      // its doc first went out) or runs it now by the old rule (decision 1: existing jobs stay where they run, and the
      // docs of a machine not updated yet). Not on the other machine: the docs meet, the home wins.
      for (const job of jobs) {
        const id = job.id as string
        const uid = uidOf(profile, id)
        if (st.homes[key(profile, uid)] || !CRON_DOC.test(`cron/${uid}.json`)) continue
        if (sel.older || (!madeHere(profile, id, uid) && (!sel.self || sel.frozen))) continue
        st.homes[key(profile, uid)] = { home: o.selfName, epoch: 0 }
        changed = dirty = true
      }
      // A job without a home that the selected machine cannot hold (its folder is not here): the other machine holds
      // it, for this one. It gets its home there, or it would stay held on both.
      if (sel.self && !sel.frozen && !sel.older) {
        for (const [k, refused] of Object.entries(st.refused)) {
          const uid = k.slice(profile.length + 1)
          if (k !== key(profile, uid) || st.homes[k] || refused.here !== null || localOf(profile, uid)) continue
          st.homes[k] = { home: o.selfName === 'mac' ? 'vps' : 'mac', epoch: 0 }
          changed = dirty = true
        }
      }
      // What the gateway's start step held is taken over, and saved, before any engine call (N-R11): a call that fails
      // must not lose it (the start step releases a stale hold only after the brain saved its state).
      let took = 0
      for (const job of jobs) if (adoptBackHold(profile, job)) took++
      if (took) {
        adopted += took
        save()
      }
      const note = st.remoteNote[profile]
      const runs: Record<string, number> = {}
      const gave: Record<string, number> = {}
      let paused = 0
      // A bot renamed meanwhile replaces the state (`renamed`): this bot's name is gone, the next gate goes on under the
      // new one (N-R12).
      const stBot = st
      for (const job of jobs) {
        if (st !== stBot) break
        const id = job.id as string
        const uid = uidOf(profile, id)
        const k = key(profile, uid)
        // The other machine on the old protocol: the selection decides, the home waits (see `Selection.older`).
        const h = sel.older ? undefined : st.homes[k]
        const last = toMs(job.last_run_at)
        if (last) runs[uid] = last
        // One job's engine call failing (N-R11): its own entries here are undone, the pass goes on, a later pass tries
        // again. Only its own (N-R12): an owner pause or a bot rename made meanwhile stays.
        const stAt = st
        const snap = { held: st.syncPaused[key(profile, id)], owner: st.owner[k], wait: st.wait[k], back: st.backHold[k] }
        const pausedBefore = paused
        try {
        // A clock set back after the start would stretch the wait: it counts from now instead (M-B7d).
        if (st.backHold[k] !== undefined && st.backHold[k] > now()) {
          st.backHold[k] = now()
          dirty = true
        }
        const since = st.backHold[k]
        if (since !== undefined) {
          // Held at this machine's start for its missed run (B7): its own, until the wait is over; moved away meanwhile,
          // held for the other machine as any other (below). A job without a home during a version skew stays its own.
          const mine = (!h && !!sel.frozen && !sel.older) || runsHere(profile, uid, sel)
          if (!mine || !st.syncPaused[key(profile, id)]) {
            delete st.backHold[k]
            dirty = true
          }
          if (mine && st.syncPaused[key(profile, id)]) {
            if (now() - since < HANDOVER_WAIT_MS) continue
            const ownerPaused = st.owner[k] ?? false
            const due = firstDue(job)
            const ranThere = publishedRuns(profile)[uid]
            const ranElsewhere = !ownerPaused && due !== null && ranThere !== undefined && ranThere >= due && !!o.dropRunTime
            let dropped = true
            if (ranElsewhere) {
              // The run time goes while it is still paused, then the resume computes the next one from now. The engine
              // keeps a paused job's run time on a schedule update, and resumed first, a tick would fire the run the
              // other machine already ran. First, before the hold is let go: the lock busy (N-R6) leaves this job held
              // for the next pass, and the rest of this pass goes on.
              try {
                dropped = await o.dropRunTime!(profile, id)
              } catch (e) {
                log(`cron ${profile}/${id}: back after being away; its run time could not be dropped yet (${e instanceof Error ? e.message : String(e)}), next pass`)
                continue
              }
            }
            delete st.backHold[k]
            delete st.syncPaused[key(profile, id)]
            delete st.wait[k]
            delete st.owner[k]
            dirty = true
            // The owner paused it meanwhile: the engine's pause becomes theirs (the start step's mark goes).
            if (ownerPaused) {
              await o.api.pause(profile, id)
              continue
            }
            // Not held by the start step any more (the owner paused it in the engine): left as it is.
            if (!dropped) continue
            if (ranElsewhere) log(`cron ${profile}/${id}: back after being away; its missed run ran on the other machine, next run from now`)
            else log(`cron ${profile}/${id}: back after being away; its missed run runs now, as the engine catches it up`)
            await o.api.resume(profile, id)
            continue
          }
        }
        // No home, and the selection decides nothing now: left as it is (a wait starts again afterwards).
        if (!h && sel.frozen && !sel.older) {
          dirty = unwait(k) || dirty
          continue
        }
        if (!runsHere(profile, uid, sel)) {
          // B9: held for the other machine with the start step's mark still on it: the engine's pause becomes the sync's
          // own (the mark goes), so no stale release at a later start can resume it.
          if (isBackHeld(job)) {
            // Not answering yet (the engine starts with the brain, N-R10): it stays paused with its mark, a later pass
            // tries again, and this pass goes on with the other jobs.
            try {
              await o.api.pause(profile, id)
            } catch (e) {
              log(`cron ${profile}/${id}: held for the other machine, its pause not made the sync's own yet (${e instanceof Error ? e.message : String(e)})`)
              continue
            }
          }
          if (h) gave[uid] = h.epoch
          dirty = unwait(k) || dirty
          if (st.syncPaused[key(profile, id)]) {
            // Held, and yet it runs: the engine's trigger resumes a paused job (a run here once, the cron screen's "run
            // now"). The run it started goes on; the schedule stays the home's.
            if (runnable(job)) {
              log(`cron ${profile}/${id}: held for ${h?.home ?? 'the other machine'} but running here, paused again`)
              await o.api.pause(profile, id)
            }
            continue
          }
          st.owner[k] = !runnable(job)
          if (runnable(job)) await o.api.pause(profile, id)
          st.syncPaused[key(profile, id)] = true
          paused++
          dirty = true
          continue
        }
        if (!st.syncPaused[key(profile, id)]) {
          dirty = unwait(k) || dirty
          continue
        }
        // Held here until now: wait for the other machine's note of this handover, or for the wait to end.
        const handover = h ? `home ${h.epoch}` : `selection ${sel.epoch}`
        if (st.wait[k]?.handover !== handover) {
          st.wait[k] = { handover, at: now() }
          dirty = true
        }
        // A move (home epoch above 0) counts only its own line in `gave`: a note without one (kept from before job
        // homes) says nothing of it. A home given where the job was taken over by the selection (epoch 0) also counts
        // the selection's note, as that handover did.
        const bySelection = sel.epoch !== null && (note?.epoch ?? -1) >= sel.epoch
        const noted = !!note && (h ? (note.gave?.[uid] ?? -1) >= h.epoch || (h.epoch === 0 && bySelection) : bySelection)
        if (!noted && now() - st.wait[k].at < HANDOVER_WAIT_MS) continue
        delete st.syncPaused[key(profile, id)]
        delete st.wait[k]
        dirty = true
        const ownerPaused = st.owner[k] ?? false
        delete st.owner[k]
        if (ownerPaused) continue
        const schedule = scheduleText(job.schedule)
        await o.api.resume(profile, id)
        // From now on: the next run is computed from the schedule again (no catch-up of the handover's gap).
        await o.api.update(profile, id, { schedule })
        const lastAny = Math.max(last ?? 0, note?.runs[uid] ?? 0)
        const every = intervalMs(schedule, new Date(now()))
        if (lastAny && every && now() - lastAny > every) {
          log(`cron ${profile}/${id}: last run older than one interval, running once at handover`)
          await o.api.trigger(profile, id)
        }
        } catch (e) {
          // The state was replaced meanwhile (a bot renamed): its entries are the rename's, left as they are.
          if (st === stAt) {
            const put = <T>(r: Record<string, T>, at: string, v: T | undefined) => {
              if (v === undefined) delete r[at]
              else r[at] = v
            }
            put(st.syncPaused, key(profile, id), snap.held)
            if (!ownerSet.has(k)) put(st.owner, k, snap.owner)
            put(st.wait, k, snap.wait)
            put(st.backHold, k, snap.back)
          }
          paused = pausedBefore
          delete gave[uid]
          log(`cron ${profile}/${id}: the engine did not take a step for this job (${e instanceof Error ? e.message : String(e)}), next pass`)
        }
      }
      // The note for the machine that takes over: written when this one gave jobs up, with its runs. A home sent back
      // goes in too (no selection handover is told by it: epoch null).
      if (st !== stBot) continue
      const back = backs[profile]
      delete backs[profile]
      if (paused || back) {
        st.runNote[profile] = { epoch: paused ? sel.epoch : null, by: o.self, runs, gave: { ...gave, ...back } }
        changed = true
      }
    }
    // What the gateway's start step held, once, as it is taken over (the count the step held).
    if (adopted) log(`cron: ${adopted} job(s) held at the start wait for the other machine before their missed run`)
    if (dirty || changed) save()
    return changed
  }

  /** Tries what was refused once more: at the start, and every REFUSED_RETRY_MS. For between two passes. */
  async function retry(profiles: string[]): Promise<void> {
    if (retriedAt !== null && now() - retriedAt < REFUSED_RETRY_MS) return
    retriedAt = now()
    const isListed = fs.existsSync(join(o.home(), 'profiles'))
    for (const k of Object.keys(readCronState(o.syncDir).refused)) {
      st = readCronState(o.syncDir)
      const [profile, uid] = k.split('/')
      const jobs = profiles.includes(profile) ? readJobsOrNull(profile) : isListed ? [] : null
      if (!jobs) continue
      const job = jobs.find((j) => uidOf(profile, j.id as string) === uid)
      const refused = profiles.includes(profile) ? stillRefused(profile, uid, job ? defOf(profile, job) : null) : null
      if (refused) {
        try {
          await writeVirtualNow(profile, `cron/${uid}.json`, Buffer.from(refused.def))
        } catch (e) {
          // The engine does not answer yet: the next pass tries, not the next hour.
          retriedAt = null
          throw e
        }
        continue
      }
      const told = st.refused[k].told
      delete st.refused[k]
      save()
      if (told) o.events?.settled(profile, uid)
    }
  }

  /** A bot got another name, here or on the other machine: its jobs stay the same ones. */
  function renamed(from: string, to: string): void {
    if (!busy) st = readCronState(o.syncDir)
    const told = Object.entries(st.refused).filter(([k, x]) => x.told && k.startsWith(`${from}/`))
    const byBot = <T>(r: Record<string, T>) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k === from ? to : k, v]))
    const byJob = <T>(r: Record<string, T>) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k.startsWith(`${from}/`) ? key(to, k.slice(from.length + 1)) : k, v]))
    st = {
      ...{ map: byBot(st.map), runNote: byBot(st.runNote), remoteNote: byBot(st.remoteNote) },
      ...{ syncPaused: byJob(st.syncPaused), owner: byJob(st.owner), refused: byJob(st.refused), homes: byJob(st.homes), wait: byJob(st.wait) },
      ...{ missed: byJob(st.missed), missedDone: byJob(st.missedDone), homeSeen: st.homeSeen, homeRuns: byBot(st.homeRuns), backHold: byJob(st.backHold) }
    }
    save()
    for (const [k, x] of told) {
      const uid = k.slice(from.length + 1)
      o.events?.settled(from, uid)
      o.events?.refused(to, uid, String((JSON.parse(x.def) as CronDef).name || uid))
    }
  }

  /** The jobs this machine holds paused for their home on the other machine, as `missedRuns` reads them; null: unknown. */
  function heldJobs(profile: string): (HeldJob & { name: string })[] | null {
    const jobs = readJobsOrNull(profile)
    if (jobs === null) return null
    const note = st.remoteNote[profile]
    const published = publishedRuns(profile)
    const homeRun = (uid: string) => Math.max(note?.runs[uid] ?? 0, published[uid] ?? 0)
    const out: (HeldJob & { name: string })[] = []
    const elsewhere = (uid: string) => {
      const h = st.homes[key(profile, uid)]
      return !!h && h.home !== o.selfName
    }
    const state = (uid: string) => ({ handled: st.missedDone[key(profile, uid)] ?? null, open: st.missed[key(profile, uid)] ?? null })
    const here = new Set<string>()
    for (const job of jobs) {
      const uid = uidOf(profile, job.id as string)
      here.add(uid)
      if (!elsewhere(uid)) continue
      const repeat = job.repeat as { times?: unknown; completed?: unknown } | null | undefined
      const times = typeof repeat?.times === 'number' ? repeat.times : null
      const lastRun = Math.max(toMs(job.last_run_at) ?? 0, homeRun(uid)) || null
      out.push({
        profile,
        uid,
        name: String(job.name || uid),
        schedule: scheduleText(job.schedule),
        ownerPaused: ownerPausedOf(profile, job),
        lastRun,
        graceMinutes: typeof job.grace_minutes === 'number' ? job.grace_minutes : null,
        done: job.state === 'completed' || (times !== null && Number(repeat?.completed ?? 0) >= times),
        ...state(uid)
      })
    }
    // A job this machine cannot hold (its folder is not here) is missed too: moving it here may work by now.
    for (const [k, refused] of Object.entries(st.refused)) {
      const uid = k.slice(profile.length + 1)
      if (k !== key(profile, uid) || refused.here !== null || here.has(uid) || !elsewhere(uid)) continue
      const def = JSON.parse(refused.def) as CronDef
      out.push({
        profile,
        uid,
        name: String(def.name || uid),
        schedule: String(def.schedule ?? ''),
        ownerPaused: def.paused === true,
        lastRun: homeRun(uid) || null,
        graceMinutes: typeof def.grace_minutes === 'number' ? def.grace_minutes : null,
        ...state(uid)
      })
    }
    return out
  }

  /**
   * The missed runs of the jobs held here for the other machine (spec 2026-12-18 decision 3), one per job with its latest
   * missed time; kept as the open ones. `homeSeenAt`: when the other machine was last seen (null: not now).
   */
  async function missed(profiles: string[], homeSeenAt: number | null, watch?: MissedWatch): Promise<{ profile: string; uid: string; due: number; name: string }[]> {
    st = readCronState(o.syncDir)
    const before = JSON.stringify([st.missed, st.homeSeen])
    if (homeSeenAt !== null && (st.homeSeen === null || homeSeenAt > st.homeSeen)) st.homeSeen = homeSeenAt
    const out: { profile: string; uid: string; due: number; name: string }[] = []
    const open: Record<string, number> = {}
    for (const profile of profiles) {
      const held = heldJobs(profile)
      if (!held) {
        // Its jobs cannot be read now: what is open stays as it is.
        for (const [k, due] of Object.entries(st.missed)) if (k.startsWith(`${profile}/`)) open[k] = due
        continue
      }
      const names = new Map(held.map((j) => [j.uid, j.name]))
      for (const m of missedRuns({ jobs: held, homeSeenAt: st.homeSeen, now: now(), watch })) {
        open[key(m.profile, m.uid)] = m.due
        out.push({ ...m, name: names.get(m.uid) ?? m.uid })
      }
    }
    for (const [k, due] of Object.entries(open)) {
      if (!out.some((m) => key(m.profile, m.uid) === k)) {
        const i = k.indexOf('/')
        const uid = k.slice(i + 1)
        out.push({ profile: k.slice(0, i), uid, due, name: uid })
      }
    }
    st.missed = open
    if (JSON.stringify([st.missed, st.homeSeen]) !== before) save()
    return out
  }

  /**
   * Runs a held job here once, for its missed run (the owner's tap in the inbox). Its home stays the other machine. The
   * engine resumes a paused job to run it and runs the whole job inside the trigger request (`_trigger_cron_job_sync`
   * -> `_fire_cron_job_for_profile` -> `fire_due`, also in the pinned engine), so the request is sent outside the lock
   * and waited for only TRIGGER_WAIT_MS: an answer by then (done, or refused) is told; later, the gate holds the job
   * again (its run goes on). The missed time counts as handled once the request is sent, whatever comes of it: a second
   * tap, or a timeout followed by a retry, must not run it twice. A job this machine could not hold is tried again
   * first; it is refused with `cron.move.cannotHold` while it still cannot.
   */
  const claimRun = locked(async (profile: string, uid: string): Promise<string | null> => {
    st = readCronState(o.syncDir)
    const k = key(profile, uid)
    // Moved here meanwhile (or never held): it runs here by its schedule, a run once here would be one too many.
    if (!st.homes[k] || st.homes[k].home === o.selfName) throw new LocalizedError('cron.missed.notHeld')
    // Nothing open for it (run here already, from another screen, or no longer missed): nothing to run.
    if (st.missed[k] === undefined) return null
    if (!localOf(profile, uid) && st.refused[k]) {
      await writeVirtualNow(profile, `cron/${uid}.json`, Buffer.from(st.refused[k].def))
      st = readCronState(o.syncDir)
    }
    const local = localOf(profile, uid)
    if (!local) throw new LocalizedError('cron.move.cannotHold')
    st.missedDone[k] = Math.max(st.missedDone[k] ?? 0, st.missed[k])
    delete st.missed[k]
    save()
    return local
  })

  async function runHere(profile: string, uid: string): Promise<void> {
    const local = await claimRun(profile, uid)
    if (!local) return
    log(`cron ${profile}/${uid}: run here once for its missed run`)
    let timer: ReturnType<typeof setTimeout> | undefined
    const sent = o.api.trigger(profile, local).then(
      () => 'done' as const,
      (e: unknown) => {
        // The engine refused it; anything else (most often the HTTP timeout) only means no answer while the run goes on.
        if (e instanceof EngineHttpError) log(`cron ${profile}/${uid}: the run here once was refused (${e.status})`)
        else log(`cron ${profile}/${uid}: the run here once is still running (no answer: ${e instanceof Error ? e.message : String(e)})`)
        return e instanceof Error ? e : new Error(String(e))
      }
    )
    // Whenever the request ends, the job is held again: the gate may not come (a version skew pauses it).
    void sent.then(() => holdAgain(profile, local)).catch((e: unknown) => log(`cron ${profile}/${uid}: holding it again failed: ${e instanceof Error ? e.message : String(e)}`))
    const answer = await Promise.race([sent, new Promise<'later'>((r) => (timer = setTimeout(() => r('later'), o.triggerWaitMs ?? TRIGGER_WAIT_MS)))])
    clearTimeout(timer)
    if (answer instanceof Error) throw answer
  }
  const holdAgain = locked(async (profile: string, local: string): Promise<void> => {
    st = readCronState(o.syncDir)
    const job = readJobs(profile).find((j) => j.id === local)
    if (st.syncPaused[key(profile, local)] && job && runnable(job)) await o.api.pause(profile, local)
  })

  return {
    virtualDocs,
    missed: locked(missed),
    runHere,
    /** A definition from the other machine (null: deleted there). */
    writeVirtual: locked(writeVirtualNow),
    gate: locked(gate),
    retry: locked(retry),
    renamed,
    uidOf,
    localOf,
    /** The job's home (`id`: this machine's job id, or the uid of a job it cannot hold); null: none yet (the old rule). */
    homeOf(profile: string, id: string): Machine | null {
      if (!busy) st = readCronState(o.syncDir)
      return st.homes[key(profile, uidOf(profile, id))]?.home ?? null
    },
    /**
     * The owner moves a job to the other machine (or back): its home one epoch up. The next gate pauses it here with the
     * run note, or holds it until the old home's note; the next config pass sends it. Throws `cron.move.same` when the
     * job is there already (a job without a home is where the old rule runs it).
     */
    move: locked(async (profile: string, id: string, to: Machine): Promise<void> => {
      st = readCronState(o.syncDir)
      const uid = uidOf(profile, id)
      const k = key(profile, uid)
      const known = st.homes[k]
      // The other machine on the old protocol knows no homes: a move would show one machine and run on another.
      if (o.selected().older) throw new LocalizedError('cron.move.updateVpsFirst')
      const where = known?.home ?? (o.selected().self ? o.selfName : other)
      if (where === to) throw new LocalizedError('cron.move.same')
      // To this machine, which could not hold it when it came (its folder or script is not here): tried again now (the
      // owner may have just put it here), refused only if it still cannot.
      if (to === o.selfName && !localOf(profile, uid) && st.refused[k]) {
        await writeVirtualNow(profile, `cron/${uid}.json`, Buffer.from(st.refused[k].def))
        st = readCronState(o.syncDir)
        if (!localOf(profile, uid)) throw new LocalizedError('cron.move.cannotHold')
      }
      st.homes[k] = { home: to, epoch: (st.homes[k]?.epoch ?? 0) + 1 }
      save()
      log(`cron ${profile}/${uid}: moved to ${to}`)
    }),
    /**
     * The job is on its way to another machine (the screens say "moving" instead of where it runs): its home is this
     * machine and the sync still holds it for the handover, or its home is the other one and this machine has not given
     * it up yet. False for a job without a home (the old rule).
     */
    moving(profile: string, id: string): boolean {
      const s = current()
      if (!busy) st = s
      const h = s.homes[key(profile, uidOf(profile, id))]
      if (!h) return false
      const held = !!s.syncPaused[key(profile, id)]
      return h.home === o.selfName ? held : !held
    },
    /** The other machine runs this job now (the cron screens show that instead of a pause). */
    elsewhere(profile: string, id: string): { paused: boolean } | null {
      const s = current()
      if (!s.syncPaused[key(profile, id)]) return null
      if (!busy) st = s
      return { paused: s.owner[key(profile, uidOf(profile, id))] ?? false }
    },
    /** The owner paused or resumed a job this sync holds paused: kept as the owner's (travels with the definition). */
    ownerPause(profile: string, id: string, paused: boolean): boolean {
      if (!busy) st = readCronState(o.syncDir)
      if (!st.syncPaused[key(profile, id)]) return false
      const k = key(profile, uidOf(profile, id))
      st.owner[k] = paused
      if (busy) ownerSet.add(k)
      if (!busy) save()
      else {
        // The step in hand saves its state when it ends; the disk gets the owner's word now, not its half-done step.
        const d = readCronState(o.syncDir)
        d.owner[k] = paused
        save(d)
      }
      return true
    }
  }
}

export type CronSync = ReturnType<typeof cronSync>

/** The cron API over the engine's HTTP routes. */
export function httpCronApi(http: { get<T>(p: string, q?: Record<string, unknown>): Promise<T>; send<T>(m: string, p: string, b?: unknown, q?: Record<string, unknown>): Promise<T> }): CronApi {
  const job = (id: string) => `/api/cron/jobs/${encodeURIComponent(id)}`
  return {
    async create(profile, body) {
      const r = await http.send<{ id?: string; job?: { id?: string } }>('POST', '/api/cron/jobs', body, { profile })
      const id = r?.id ?? r?.job?.id
      if (!id) throw new Error('cron create: no id')
      return id
    },
    update: async (profile, id, updates) => void (await updateCronJob(http, id, updates, { profile })),
    pause: async (profile, id) => void (await http.send('POST', `${job(id)}/pause`, undefined, { profile })),
    resume: async (profile, id) => void (await http.send('POST', `${job(id)}/resume`, undefined, { profile })),
    remove: async (profile, id) => void (await http.send('DELETE', job(id), undefined, { profile })),
    trigger: async (profile, id) => void (await http.send('POST', `${job(id)}/trigger`, undefined, { profile }))
  }
}
