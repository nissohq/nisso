import type { CronJob, CronJobInput, CronJobUpdates, CronRun, DeliveryTarget } from '../../shared/cron'
import { EngineHttpError, type EngineHttp } from '../engine-api/http'
import { AdminError } from './admin'
import { ownProfiles, SHARE_PROFILE } from '../../shared/sharing'
import { cronElsewhere, cronOwnerPause } from '../../core/sync/guard'

type Http = Pick<EngineHttp, 'get' | 'send'>

const DEFAULT_PROFILE = 'default'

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

  /** Phase 3: a job the other machine runs is shown with the owner's own pause, and where it runs. */
  function asOwnerSees(j: CronJob): CronJob {
    const where = cronElsewhere(j.profile || DEFAULT_PROFILE, j.id)
    if (!where) return j
    return { ...j, enabled: !where.paused, state: where.paused ? 'paused' : 'scheduled', next_run_at: null, runs_on: where.on, owner_paused: where.paused }
  }

  async function cronRuns(jobId: string, limit = 20, profile?: string): Promise<CronRun[]> {
    const r = await wrap(http.get<{ runs?: CronRun[] }>(`${job(jobId)}/runs`, { limit, ...q(profile) }))
    return Array.isArray(r?.runs) ? r.runs : []
  }

  async function cronDeliveryTargets(profile?: string): Promise<DeliveryTarget[]> {
    const r = await wrap(http.get<{ targets?: DeliveryTarget[] }>('/api/cron/delivery-targets', q(profile)))
    return Array.isArray(r?.targets) ? r.targets : []
  }

  async function cronCreate(input: CronJobInput, profile?: string): Promise<CronJob> {
    assertOwnProfile(profile)
    const schedule = typeof input?.schedule === 'string' ? input.schedule.trim() : ''
    if (!schedule) throw new AdminError('http', 'admin.scheduleRequired')
    const body = { ...input, schedule, deliver: input.deliver || 'local' }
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
    return wrap(http.send<CronJob>('PUT', job(id), { updates }, q(profile)))
  }

  const action = (name: 'pause' | 'resume' | 'trigger' | 'cancel') => async (id: string, profile?: string): Promise<void> => {
    await assertOwnJob(id, profile)
    if ((name === 'pause' || name === 'resume') && cronOwnerPause(profile || DEFAULT_PROFILE, id, name === 'pause')) return
    await wrap(http.send('POST', `${job(id)}/${name}`, undefined, q(profile)))
  }

  async function cronDelete(id: string, profile?: string): Promise<void> {
    await assertOwnJob(id, profile)
    await wrap(http.send('DELETE', job(id), undefined, q(profile)))
  }

  return {
    cronJobs,
    cronRuns,
    cronDeliveryTargets,
    cronCreate,
    cronUpdate,
    cronPause: action('pause'),
    cronResume: action('resume'),
    cronTrigger: action('trigger'),
    cronCancel: action('cancel'),
    cronDelete
  }
}

export type CronAdmin = ReturnType<typeof createCronAdmin>
