/** Engine cron types (docs/hermes-api-reference.md §3). Tolerant: the server may add fields. */

export interface CronSchedule {
  kind: string
  expr: string
  display: string
}

export interface CronExecution {
  id: string
  status: string
  claimed_at: number | string | null
  error: string | null
}

export interface CronJob {
  id: string
  name: string
  prompt: string
  schedule: CronSchedule
  schedule_display: string
  enabled: boolean
  state: string
  next_run_at: number | string | null
  last_run_at: number | string | null
  last_error: string | null
  latest_execution: CronExecution | null
  live_execution?: unknown
  profile: string
  profile_name: string
  is_default_profile: boolean
  /** Phase 3 (two machines): the other machine runs this job now; this machine holds it paused. */
  runs_on?: 'mac' | 'vps'
  /** Set by the cron listing for such a job: the owner's own pause. */
  owner_paused?: boolean
  /** A move to `runs_on` that the new home has not taken over yet (the old home pauses it, the new one waits up to 3 min). */
  moving?: boolean
}

/** A run is either session-backed (`source: 'session'`) or an output document; both share these fields. */
export interface CronRun {
  id: string
  source: string
  title: string
  preview: string
  started_at: number | string | null
  ended_at: number | string | null
  is_active: boolean
  cron_job_id?: string
  profile?: string
  [extra: string]: unknown
}

export interface CronJobInput {
  schedule: string
  name?: string
  prompt?: string
  /** Always the app's own ('local'): Nisso has no messaging channels. */
  deliver?: string
  model?: string
  provider?: string
  skills?: string[]
  timezone?: string
  repeat?: number
  /** Created switched off: it never runs before someone switches it on. */
  paused?: boolean
  /** A file in the bot's `scripts` folder. */
  script?: string
  /** Ids of jobs whose last result it reads; "self" is its own. */
  context_from?: string[]
  /** An empty list means no tools at all. */
  enabled_toolsets?: string[]
  workdir?: string
  no_agent?: boolean
  grace_minutes?: number
  catch_up?: boolean
  wrap_response?: boolean
}

/** The last ones can only be set on a job that is there. */
export type CronJobUpdates = Partial<Omit<CronJobInput, 'paused'>> & {
  enabled?: boolean
  failure_deliver?: string
  reasoning_effort?: string
  monitor_script?: string
  monitor_url?: string
  interpreter?: string
  attach_to_session?: boolean
}
