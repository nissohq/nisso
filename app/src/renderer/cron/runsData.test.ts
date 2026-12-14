import { act, renderHook, waitFor } from '@testing-library/react'
import type { CronJob, CronRun } from '../../shared/cron'
import type { NissoApi } from '../../shared/ipc'
import { clearRunsCache, fetchAllRuns, normalizeRun, useCronRuns } from './runsData'

const job = (id: string, extra: Partial<CronJob> = {}): CronJob => ({
  id, name: `job-${id}`, prompt: 'p', schedule: { kind: 'cron', expr: '0 9 * * *', display: '' }, schedule_display: '',
  enabled: true, state: 'scheduled', next_run_at: null, last_run_at: null, last_error: null, latest_execution: null,
  profile: 'default', profile_name: 'default', is_default_profile: true, ...extra
})
const run = (id: string, started: number | string | null, extra: Partial<CronRun> = {}): CronRun => ({
  id, source: 'cron', title: id, preview: 'p', started_at: started, ended_at: null, is_active: false, ...extra
})

beforeEach(() => clearRunsCache())

test('normalizeRun handles ISO, epoch seconds and ms; null start gives null', () => {
  const j = job('a')
  const ms = new Date(2026, 10, 24, 9).getTime()
  expect(normalizeRun(j, run('1', ms / 1000))!.at).toBe(ms)
  expect(normalizeRun(j, run('2', ms))!.at).toBe(ms)
  expect(normalizeRun(j, run('3', new Date(ms).toISOString()))!.at).toBe(ms)
  expect(normalizeRun(j, run('4', null))).toBeNull()
})

test('normalizeRun status, error and sessionId', () => {
  const j = job('a')
  const bad = normalizeRun(j, run('x', 1_800_000_000, { title: 'FAILED · boom' }))!
  expect(bad).toMatchObject({ status: 'bad', error: 'boom', sessionId: 'x', jobId: 'a', jobName: 'job-a' })
  expect(normalizeRun(j, run('c', 1_800_000_000, { title: 'CANCELLED · stopped by user' }))).toMatchObject({ status: 'bad', error: 'stopped by user' })
  expect(normalizeRun(j, run('m', 1_800_000_000, { title: 'MISSED · Script-only run', preview: 'no output' }))).toMatchObject({ status: 'bad', error: 'Script-only run' })
  expect(normalizeRun(j, run('f', 1_800_000_000, { title: 'FAILED', preview: 'trace' }))).toMatchObject({ status: 'bad', error: 'trace' })
  expect(normalizeRun(j, run('ok', 1_800_000_000, { title: 'Daily summary about failed logins' }))!.status).toBe('ok')
  expect(normalizeRun(j, run('r', 1_800_000_000, { title: 'RUNNING · x' }))!.status).toBe('live')
  const live = normalizeRun(j, run('y', 1_800_000_000, { is_active: true }))!
  expect(live.status).toBe('live')
  const doc = normalizeRun(j, run('cron_output:z', 1_800_000_000, { source: 'cron_output' }))!
  expect(doc).toMatchObject({ status: 'ok', error: null, sessionId: null })
})

test('fetchAllRuns survives a rejecting job and keeps concurrency <= 4', async () => {
  let inflight = 0
  let peak = 0
  window.nisso = {
    cronRuns: vi.fn(async (id: string) => {
      inflight++
      peak = Math.max(peak, inflight)
      await new Promise((r) => setTimeout(r, 5))
      inflight--
      if (id === 'j3') throw new Error('404')
      return [run(`r-${id}`, 1_800_000_000 + Number(id.slice(1)))]
    })
  } as unknown as NissoApi
  const jobs = Array.from({ length: 10 }, (_, i) => job(`j${i}`))
  const runs = await fetchAllRuns(jobs)
  expect(runs).toHaveLength(9)
  expect(peak).toBeLessThanOrEqual(4)
  expect(runs[0].at).toBeGreaterThan(runs[1].at)
})

test('useCronRuns: second mount within 60 s does not refetch', async () => {
  const cronRuns = vi.fn(async () => [run('r1', 1_800_000_000)])
  window.nisso = { cronRuns } as unknown as NissoApi
  const jobs = [job('a'), job('b')]
  const first = renderHook(() => useCronRuns(jobs))
  await waitFor(() => expect(first.result.current.runs).toHaveLength(2))
  expect(cronRuns).toHaveBeenCalledTimes(2)
  first.unmount()
  const second = renderHook(() => useCronRuns(jobs))
  await waitFor(() => expect(second.result.current.runs).toHaveLength(2))
  expect(cronRuns).toHaveBeenCalledTimes(2)
})

test('forced reload refetches (not the in-flight pre-change fetch) and the flag resets afterwards', async () => {
  let n = 0
  const gates: Array<() => void> = []
  const cronRuns = vi.fn(() => new Promise<CronRun[]>((res) => {
    const id = `r${++n}`
    gates.push(() => res([run(id, 1_800_000_000)]))
  }))
  window.nisso = { cronRuns } as unknown as NissoApi
  const jobs = [job('a')]
  const { result, rerender } = renderHook(() => useCronRuns(jobs))
  await waitFor(() => expect(cronRuns).toHaveBeenCalledTimes(1))
  act(() => result.current.reload())
  await waitFor(() => expect(cronRuns).toHaveBeenCalledTimes(2))
  gates[1]()
  await waitFor(() => expect(result.current.runs?.[0].id).toBe('r2'))
  gates[0]()
  await new Promise((r) => setTimeout(r, 10))
  expect(result.current.runs?.[0].id).toBe('r2')
  rerender()
  expect(cronRuns).toHaveBeenCalledTimes(2)
})

test('fetchAllRuns asks the engine for 100 runs per job', async () => {
  const cronRuns = vi.fn(async () => [])
  window.nisso = { cronRuns } as unknown as NissoApi
  await fetchAllRuns([job('a')])
  expect(cronRuns).toHaveBeenCalledWith('a', 100, 'default')
})
