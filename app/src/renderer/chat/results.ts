import type { TurnStep } from './parts/TurnSteps'
import { inResult, toolOf } from './toolResult'

export interface MadeJob {
  id: string
  name: string
  schedule: string
}
export interface Results {
  /** Paths, as the tool gave them back. */
  docs: string[]
  jobs: MadeJob[]
}

const DOC_TOOL = /(^|[_.:-])doc_(write|append)$/
const JOB_TOOL = /^cronjob(_manage)?$/
const text = (v: unknown): string => (typeof v === 'string' ? v : '')

const docIn = (o: Record<string, unknown>): string | null => (o.ok === true && text(o.path) ? text(o.path) : null)
// Only the creation of a job answers with the job's id beside it.
const jobIn = (o: Record<string, unknown>): MadeJob | null =>
  o.success === true && text(o.job_id) ? { id: text(o.job_id), name: text(o.name), schedule: text(o.schedule) } : null

/** The documents that these tool calls wrote and the scheduled jobs that they made, each once. */
export function resultsOf(steps: readonly TurnStep[]): Results {
  const docs = new Set<string>()
  const jobs = new Map<string, MadeJob>()
  for (const s of steps) {
    if (s.isError) continue
    const tool = toolOf(s)
    const doc = DOC_TOOL.test(tool) ? inResult(s.result, docIn) : null
    const job = JOB_TOOL.test(tool) ? inResult(s.result, jobIn) : null
    if (doc) docs.add(doc)
    if (job) jobs.set(job.id, job)
  }
  return { docs: [...docs], jobs: [...jobs.values()] }
}
