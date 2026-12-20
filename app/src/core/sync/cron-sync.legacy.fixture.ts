// The cron sync as released before job homes (0.1.3), kept unchanged for the mixed-version tests only: a machine that
// is not updated yet. Do not edit; do not import outside tests.
import fs from 'node:fs'
import { join } from 'node:path'
import { nextOccurrences } from '../../renderer/cron/cronExpr'
import { EngineHttpError } from '../../main/engine-api/http'
import { nissoProfileHome } from '../move/nisso'

/**
 * Scheduled jobs on two machines (spec 2026-12-12 §16.6, phase 3). One job list on both machines: each job's
 * definition is a doc `bot/<profile>/cron/<uid>.json` (never the whole jobs.json: its run state stays local). Only the
 * selected own machine runs them; the other machine pauses every job with a pause of its own (remembered here, never
 * shown as the owner's). The owner's pause is part of the definition and always wins.
 *
 * A handover: the newly selected machine waits for the old one's last-run note (`cronrun.json`, written when it gave
 * the jobs up) or for HANDOVER_WAIT_MS, then resumes each job with its next run computed from now. Missed runs are not
 * caught up, except a job whose last run (on either machine) is older than one full interval: it runs once.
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
export const HANDOVER_WAIT_MS = 3 * 60_000
/** A folder or script that was missing may be there by now. */
export const REFUSED_RETRY_MS = 60 * 60_000

export type CronDef = Record<string, unknown> & { schedule: string; paused: boolean }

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

/** Asking again would not change it. */
const isRefusal = (e: unknown): boolean => e instanceof EngineHttpError && (e.status === 400 || e.status === 422)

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
  return Object.fromEntries(Object.entries(def).sort(([a], [b]) => a.localeCompare(b))) as CronDef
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

/** Who runs the jobs now, from this machine's view. `epoch` null: unknown (offline); `forced`: a switch back by hand. */
export interface Selection {
  self: boolean
  epoch: number | null
  forced?: boolean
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
}

interface CronState {
  /** Per bot: the job's uid (its id on the machine that made it) → this machine's job id. */
  map: Record<string, Record<string, string>>
  /** `profile/localId` of jobs this sync paused (not the owner). */
  syncPaused: Record<string, true>
  /** `profile/uid` → the owner's pause, for jobs this sync holds paused. */
  owner: Record<string, boolean>
  /** Per bot: the last-run note this machine wrote when it gave the jobs up. */
  runNote: Record<string, { epoch: number | null; by: string; runs: Record<string, number> }>
  /** Per bot: the other machine's last-run note. */
  remoteNote: Record<string, { epoch: number | null; by: string; runs: Record<string, number> }>
  /**
   * `profile/uid` → a definition that this machine's engine refused (its folder or script is not here), as it came, and
   * the one that is here instead (null: no job). The scan shows the first, or the other machine would lose it. Also kept
   * while a job is made in two steps, or waits for its pause or resume. `told`: the owner has heard of it.
   */
  refused: Record<string, Refused>
  /** When this machine first saw itself selected with paused jobs (per epoch). */
  waitSince: { epoch: number | null; at: number } | null
}

const STATE = 'cron-state.json'
const EMPTY = (): CronState => ({ map: {}, syncPaused: {}, owner: {}, runNote: {}, remoteNote: {}, refused: {}, waitSince: null })

export function readCronState(syncDir: string): CronState {
  try {
    return { ...EMPTY(), ...(JSON.parse(fs.readFileSync(join(syncDir, STATE), 'utf8')) as Partial<CronState>) }
  } catch {
    return EMPTY()
  }
}

export function cronSync(o: { syncDir: string; self: string; home: () => string; api: CronApi; selected: () => Selection; events?: CronSyncEvents; now?: () => number; log?: (m: string) => void }) {
  const now = o.now ?? Date.now
  const log = o.log ?? ((m: string) => console.info(`[sync] ${m}`))
  let st = readCronState(o.syncDir)
  let retriedAt: number | null = null
  const save = (): void => {
    fs.mkdirSync(o.syncDir, { recursive: true, mode: 0o700 })
    const f = join(o.syncDir, STATE)
    fs.writeFileSync(`${f}.tmp`, JSON.stringify(st), { mode: 0o600 })
    fs.renameSync(`${f}.tmp`, f)
  }
  const key = (profile: string, id: string) => `${profile}/${id}`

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
    st.syncPaused[key(profile, job.id as string)] ? (st.owner[key(profile, uidOf(profile, job.id as string))] ?? false) : !runnable(job)

  const defOf = (profile: string, job: Record<string, unknown>): string => JSON.stringify(jobDef(job, ownerPausedOf(profile, job)))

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
    st = readCronState(o.syncDir)
    const jobs = readJobsOrNull(profile)
    if (jobs === null) return null
    const out: { rel: string; content: Buffer }[] = []
    const put = (uid: string, def: string) => out.push({ rel: `cron/${uid}.json`, content: Buffer.from(def) })
    const here = new Set<string>()
    for (const job of jobs) {
      const uid = uidOf(profile, job.id as string)
      if (!CRON_DOC.test(`cron/${uid}.json`)) continue
      const def = defOf(profile, job)
      here.add(uid)
      put(uid, stillRefused(profile, uid, def)?.def ?? def)
    }
    for (const [k, refused] of Object.entries(st.refused)) {
      const uid = k.slice(profile.length + 1)
      if (k === key(profile, uid) && refused.here === null && !here.has(uid)) put(uid, refused.def)
    }
    const note = st.runNote[profile]
    if (note) out.push({ rel: CRONRUN_DOC, content: Buffer.from(JSON.stringify(note)) })
    return out
  }

  /** A definition from the other machine (null: deleted there). */
  async function writeVirtual(profile: string, rel: string, content: Buffer | null): Promise<void> {
    st = readCronState(o.syncDir)
    if (rel === CRONRUN_DOC) {
      if (content) {
        const note = JSON.parse(content.toString('utf8')) as CronState['remoteNote'][string]
        if (note.by !== o.self) st.remoteNote[profile] = note
      }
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
      settled()
      return
    }
    const def = JSON.parse(content.toString('utf8')) as CronDef
    const { paused, ...fields } = def
    const sel = o.selected()
    const refuse = (here: string | null) => {
      log(`cron ${profile}/${uid}: this machine cannot hold the job as it is on the other one`)
      st.refused[key(profile, uid)] = { def: content.toString('utf8'), here, told: true }
      if (!was?.told) o.events?.refused(profile, uid, String(fields.name || uid))
      save()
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
      // Half a job could run otherwise than the owner meant: paused until the rest is in.
      body.paused = sel.self && isWhole ? paused : true
      let id: string
      try {
        id = await o.api.create(profile, body)
      } catch (e) {
        if (!isRefusal(e)) throw e
        return refuse(null)
      }
      // Noted before the next step: what fails there comes again, and must find this job and not make another.
      ;(st.map[profile] ??= {})[uid] = id
      if (!sel.self) {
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
      if (!sel.self) st.owner[key(profile, uid)] = paused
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
    // The owner's pause holds also for the old definition; a resume was meant for the new one.
    if (isRefused && !paused) return refuse(job ? defOf(profile, job) : null)
    if (st.syncPaused[key(profile, local)]) st.owner[key(profile, uid)] = paused
    else if (job && runnable(job) === paused) await follow(local, job)
    if (isRefused) refuse(defOf(profile, jobHere() ?? job ?? {}))
    else settled()
  }

  /**
   * Pauses or resumes this machine's jobs to match the selection (after every config pass). True when it wrote a new
   * last-run note: the caller pushes it at once, so the machine taking over need not wait for the next pass.
   */
  async function gate(profiles: string[]): Promise<boolean> {
    st = readCronState(o.syncDir)
    const sel = o.selected()
    if (!sel.self) {
      let noted = false
      for (const profile of profiles) {
        const runs: Record<string, number> = {}
        let paused = 0
        for (const job of readJobs(profile)) {
          const id = job.id as string
          const uid = uidOf(profile, id)
          const last = toMs(job.last_run_at)
          if (last) runs[uid] = last
          if (st.syncPaused[key(profile, id)]) continue
          st.owner[key(profile, uid)] = !runnable(job)
          if (runnable(job)) await o.api.pause(profile, id)
          st.syncPaused[key(profile, id)] = true
          paused++
        }
        // The note for the machine that takes over: written once per handover (its epoch), with this machine's runs.
        if (paused) {
          st.runNote[profile] = { epoch: sel.epoch, by: o.self, runs }
          noted = true
        }
      }
      st.waitSince = null
      save()
      return noted
    }
    const held = Object.keys(st.syncPaused)
    if (!held.length) return false
    if (!st.waitSince || st.waitSince.epoch !== sel.epoch) st.waitSince = { epoch: sel.epoch, at: now() }
    for (const profile of profiles) {
      const mine = held.filter((k) => k.startsWith(`${profile}/`))
      if (!mine.length) continue
      const note = st.remoteNote[profile]
      const noted = !!note && sel.epoch !== null && (note.epoch ?? -1) >= sel.epoch
      if (!noted && !sel.forced && now() - st.waitSince.at < HANDOVER_WAIT_MS) continue
      for (const job of readJobs(profile)) {
        const id = job.id as string
        if (!st.syncPaused[key(profile, id)]) continue
        const uid = uidOf(profile, id)
        delete st.syncPaused[key(profile, id)]
        const ownerPaused = st.owner[key(profile, uid)] ?? false
        delete st.owner[key(profile, uid)]
        if (ownerPaused) continue
        const schedule = scheduleText(job.schedule)
        await o.api.resume(profile, id)
        // From now on: the next run is computed from the schedule again (no catch-up of the switch's gap).
        await o.api.update(profile, id, { schedule })
        const last = Math.max(toMs(job.last_run_at) ?? 0, note?.runs[uid] ?? 0)
        const every = intervalMs(schedule, new Date(now()))
        if (last && every && now() - last > every) {
          log(`cron ${profile}/${id}: last run older than one interval, running once at handover`)
          await o.api.trigger(profile, id)
        }
      }
      delete st.remoteNote[profile]
    }
    save()
    return false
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
          await writeVirtual(profile, `cron/${uid}.json`, Buffer.from(refused.def))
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
    st = readCronState(o.syncDir)
    const told = Object.entries(st.refused).filter(([k, x]) => x.told && k.startsWith(`${from}/`))
    const byBot = <T>(r: Record<string, T>) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k === from ? to : k, v]))
    const byJob = <T>(r: Record<string, T>) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k.startsWith(`${from}/`) ? key(to, k.slice(from.length + 1)) : k, v]))
    st = {
      ...{ map: byBot(st.map), runNote: byBot(st.runNote), remoteNote: byBot(st.remoteNote), waitSince: st.waitSince },
      ...{ syncPaused: byJob(st.syncPaused), owner: byJob(st.owner), refused: byJob(st.refused) }
    }
    save()
    for (const [k, x] of told) {
      const uid = k.slice(from.length + 1)
      o.events?.settled(from, uid)
      o.events?.refused(to, uid, String((JSON.parse(x.def) as CronDef).name || uid))
    }
  }

  return {
    virtualDocs,
    writeVirtual,
    gate,
    retry,
    renamed,
    uidOf,
    localOf,
    /** The other machine runs this job now (the cron screens show that instead of a pause). */
    elsewhere(profile: string, id: string): { paused: boolean } | null {
      const s = readCronState(o.syncDir)
      if (!s.syncPaused[key(profile, id)]) return null
      st = s
      return { paused: s.owner[key(profile, uidOf(profile, id))] ?? false }
    },
    /** The owner paused or resumed a job this sync holds paused: kept as the owner's (travels with the definition). */
    ownerPause(profile: string, id: string, paused: boolean): boolean {
      st = readCronState(o.syncDir)
      if (!st.syncPaused[key(profile, id)]) return false
      st.owner[key(profile, uidOf(profile, id))] = paused
      save()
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
    update: async (profile, id, updates) => void (await http.send('PUT', job(id), { updates }, { profile })),
    pause: async (profile, id) => void (await http.send('POST', `${job(id)}/pause`, undefined, { profile })),
    resume: async (profile, id) => void (await http.send('POST', `${job(id)}/resume`, undefined, { profile })),
    remove: async (profile, id) => void (await http.send('DELETE', job(id), undefined, { profile })),
    trigger: async (profile, id) => void (await http.send('POST', `${job(id)}/trigger`, undefined, { profile }))
  }
}
