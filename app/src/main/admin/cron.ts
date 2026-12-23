import type { CronJob, CronJobInput, CronJobUpdates, CronRun } from '../../shared/cron'
import { EngineHttpError, type EngineHttp } from '../engine-api/http'
import { AdminError } from './admin'
import { updateCronJob } from '../../core/cron-update'
import { ownProfiles, SHARE_PROFILE } from '../../shared/sharing'
import { cronElsewhere, cronHome, cronMove as moveJob, cronMoving, cronOwnerPause } from '../../core/sync/guard'

type Http = Pick<EngineHttp, 'get' | 'send'>

const DEFAULT_PROFILE = 'default'
/** Nisso has no messaging channels: a job's results and its failure notices go to the app, whatever was asked. */
const APP_DELIVER = 'local'
/** The engine answers a manual start only when the run is over; a refusal comes at once. No answer by then: it runs. */
export const TRIGGER_WAIT_MS = 5_000

/** Same mapping as the other admin calls: 404 -> notfound, other HTTP errors -> http. */
async function wrap<T>(p: Promise<T>): Promise<T> {
  try {
    return await p
  } catch (e) {
    if (!(e instanceof EngineHttpError)) throw e
    if (e.status === 404) throw new AdminError('notfound', 'admin.notFound')
    let d = ''
    try {
      const x = JSON.parse(e.body)?.detail
      if (typeof x === 'string') d = x
    } catch {
      /* not json */
    }
    throw d ? new AdminError('http', 'admin.engineHttpDetail', { status: e.status, detail: d }) : new AdminError('http', 'admin.engineHttp', { status: e.status })
  }
}

function assertOwnProfile(profile?: string | null): void {
  if (SHARE_PROFILE.test(String(profile ?? '').trim().toLowerCase())) throw new AdminError('notfound', 'admin.notFound')
}

export function createCronAdmin(http: Http) {
  const q = (profile?: string) => ({ profile: profile || DEFAULT_PROFILE })
  const job = (id: string) => `/api/cron/jobs/${encodeURIComponent(String(id))}`

  async function cronJobs(profile = 'all'): Promise<CronJob[]> {
    const r = await wrap(http.get<unknown>('/api/cron/jobs', q(profile)))
    // A share is not the owner's bot: its jobs are not listed.
    const own = Array.isArray(r) ? (r as CronJob[]).filter((j) => !j?.profile || ownProfiles([j.profile]).length > 0) : []
    return own.map(asOwnerSees)
  }

  /**
   * Phase 3: each job says where it runs (its home); one the other machine runs is shown with the owner's own pause. One
   * on its way to its new home says so (`moving`, its home already the new one) until that machine has taken it over.
   */
  function asOwnerSees(j: CronJob): CronJob {
    const profile = j.profile || DEFAULT_PROFILE
    const moving = cronMoving(profile, j.id) ? { moving: true } : {}
    const where = cronElsewhere(profile, j.id)
    if (!where) {
      const home = cronHome(profile, j.id)
      return home ? { ...j, runs_on: home, ...moving } : j
    }
    return { ...j, enabled: !where.paused, state: where.paused ? 'paused' : 'scheduled', next_run_at: null, runs_on: where.on, owner_paused: where.paused, ...moving }
  }

  async function cronRuns(jobId: string, limit = 20, profile?: string): Promise<CronRun[]> {
    const r = await wrap(http.get<{ runs?: CronRun[] }>(`${job(jobId)}/runs`, { limit, ...q(profile) }))
    return Array.isArray(r?.runs) ? r.runs : []
  }

  async function cronCreate(input: CronJobInput, profile?: string): Promise<CronJob> {
    assertOwnProfile(profile)
    const schedule = typeof input?.schedule === 'string' ? input.schedule.trim() : ''
    if (!schedule) throw new AdminError('http', 'admin.scheduleRequired')
    const { failure_deliver: _f, ...rest } = input as CronJobInput & { failure_deliver?: unknown }
    const body = { ...rest, schedule, deliver: APP_DELIVER }
    return wrap(http.send<CronJob>('POST', '/api/cron/jobs', body, q(profile)))
  }

  /** A share's job is nobody's to change here. The profile is only a hint to the engine, which acts on the job wherever it is: ask whose it is. */
  async function assertOwnJob(id: string, profile?: string): Promise<void> {
    assertOwnProfile(profile)
    let owner: string | null | undefined
    try {
      owner = (await http.get<CronJob | undefined>(job(id), q(profile)))?.profile
    } catch (e) {
      if (!(e instanceof EngineHttpError && e.status === 404)) await wrap(Promise.reject(e))
      owner = await ownerByName(id, profile)
    }
    assertOwnProfile(owner)
  }

  /** The actions, unlike the GET, also take a job's name: the named profile's job first, then any other's. Nothing when there is none: the action itself says so. */
  async function ownerByName(name: string, profile?: string): Promise<string | null | undefined> {
    const r = await wrap(http.get<unknown>('/api/cron/jobs', q('all')))
    const owners = (Array.isArray(r) ? (r as CronJob[]) : []).filter((j) => j?.id === name || j?.name === name).map((j) => j.profile)
    return owners.find((p) => p === q(profile).profile) ?? owners.find((p) => SHARE_PROFILE.test(String(p)))
  }

  async function cronUpdate(id: string, updates: CronJobUpdates, profile?: string): Promise<CronJob> {
    await assertOwnJob(id, profile)
    // On the machine that does not run the jobs, `enabled` is the owner's pause, kept by the sync.
    if (updates && typeof (updates as { enabled?: unknown }).enabled === 'boolean' && cronOwnerPause(profile || DEFAULT_PROFILE, id, !(updates as { enabled: boolean }).enabled)) {
      const { enabled: _e, ...rest } = updates as Record<string, unknown>
      updates = rest as CronJobUpdates
    }
    // What the listing adds (where it runs, a move on its way, the owner's pause there) is the app's, never the engine's.
    if (updates) {
      const { runs_on: _r, moving: _m, owner_paused: _o, ...rest } = updates as CronJobUpdates & Pick<CronJob, 'runs_on' | 'moving' | 'owner_paused'>
      updates = rest
    }
    if (updates && Object.hasOwn(updates, 'deliver')) updates = { ...updates, deliver: APP_DELIVER }
    // An empty one is cleared (failures then go where the results go); any other goes to the app.
    if (updates && Object.hasOwn(updates, 'failure_deliver') && updates.failure_deliver) updates = { ...updates, failure_deliver: APP_DELIVER }
    return wrap(updateCronJob<CronJob>(http, String(id), updates as Record<string, unknown>, q(profile)))
  }

  const action = (name: 'pause' | 'resume' | 'cancel') => async (id: string, profile?: string): Promise<void> => {
    await assertOwnJob(id, profile)
    if ((name === 'pause' || name === 'resume') && cronOwnerPause(profile || DEFAULT_PROFILE, id, name === 'pause')) return
    await wrap(http.send('POST', `${job(id)}/${name}`, undefined, q(profile)))
  }

  /** Resolves when the run has started (or is already over), rejects when the engine refused it or cannot be reached. */
  async function cronTrigger(id: string, profile?: string): Promise<void> {
    await assertOwnJob(id, profile)
    const run = wrap(http.send('POST', `${job(id)}/trigger`, undefined, q(profile)))
    let timer: NodeJS.Timeout | undefined
    const runs = new Promise<void>((r) => (timer = setTimeout(r, TRIGGER_WAIT_MS)))
    // Its later end (most often our own timeout) says nothing about the run: the job's own state does. The race handles it.
    await Promise.race([run, runs]).finally(() => clearTimeout(timer))
  }

  /** Task 8: the job's home becomes the other machine (`to`); the sync hands it over. */
  async function cronMove(id: string, to: 'mac' | 'vps', profile?: string): Promise<void> {
    if (to !== 'mac' && to !== 'vps') throw new AdminError('notfound', 'admin.notFound')
    await assertOwnJob(id, profile)
    await moveJob(profile || DEFAULT_PROFILE, String(id), to)
  }

  async function cronDelete(id: string, profile?: string): Promise<void> {
    await assertOwnJob(id, profile)
    await wrap(http.send('DELETE', job(id), undefined, q(profile)))
  }

  return {
    cronJobs,
    cronRuns,
    cronCreate,
    cronUpdate,
    cronPause: action('pause'),
    cronResume: action('resume'),
    cronTrigger,
    cronCancel: action('cancel'),
    cronMove,
    cronDelete
  }
}

export type CronAdmin = ReturnType<typeof createCronAdmin>
