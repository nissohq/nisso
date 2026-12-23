import { describe, expect, it } from 'vitest'
import { jobRuns, waitsForOwner } from './jobs'

const http = (workers: Record<string, unknown>, boards: unknown = [{ slug: 'main' }, { slug: 'old', archived: true }]) => ({
  get: async (path: string, q?: Record<string, unknown>) => (path.endsWith('/boards') ? { boards } : workers[String(q?.board)]) as never
})
const cron = (jobs: unknown[]) => async () => jobs as never

describe('jobRuns', () => {
  it('a card the bot works on', async () => {
    const h = http({ main: { workers: [{ profile: 'mira' }, { task_assignee: 'alfa' }] } })
    expect(await jobRuns('mira', { http: h, cronJobs: cron([]) })).toBe(true)
    expect(await jobRuns('alfa', { http: h, cronJobs: cron([]) })).toBe(true)
    expect(await jobRuns('beta', { http: h, cronJobs: cron([]) })).toBe(false)
  })

  it('a scheduled job that runs, not one that is over or another bot’s', async () => {
    const h = http({ main: { workers: [] } })
    expect(await jobRuns('mira', { http: h, cronJobs: cron([{ profile: 'mira', live_execution: { id: 'x' } }]) })).toBe(true)
    expect(await jobRuns('mira', { http: h, cronJobs: cron([{ profile: 'mira', latest_execution: { status: 'completed' } }]) })).toBe(false)
    expect(await jobRuns('mira', { http: h, cronJobs: cron([{ profile: 'alfa', live_execution: { id: 'x' } }]) })).toBe(false)
  })

  it('an answer without the lists rejects', async () => {
    await expect(jobRuns('mira', { http: http({}), cronJobs: cron([]) })).rejects.toThrow()
    await expect(jobRuns('mira', { http: http({}, null), cronJobs: cron([]) })).rejects.toThrow()
  })
})

it('waitsForOwner: the bot’s own open question or blocked card since the work began', () => {
  const ask = (over: object, at = 100) => [{ key: 'k', title: 't', kind: 'ask', who: 'Mira', at, ask: { askId: 'a', question: 'q', expectsAnswer: true, profile: 'mira', ...over } }] as never
  expect(waitsForOwner(ask({}), 'mira', 90_000)).toBe(true)
  expect(waitsForOwner(ask({}), 'mira', 200_000)).toBe(false)
  expect(waitsForOwner(ask({ expectsAnswer: false }), 'mira', 0)).toBe(false)
  expect(waitsForOwner(ask({ profile: 'alfa' }), 'mira', 0)).toBe(false)
  expect(waitsForOwner([{ key: 'k', title: 't', kind: 'blocked', who: 'mira', at: 100 }] as never, 'mira', 0)).toBe(true)
  expect(waitsForOwner([{ key: 'k', title: 't', kind: 'blocked', who: 'mira', at: 100, closed: { at: 101, reason: 'answered' } }] as never, 'mira', 0)).toBe(false)
})
