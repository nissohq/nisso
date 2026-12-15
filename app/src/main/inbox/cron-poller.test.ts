// @vitest-environment node
import { describe, it, expect, vi, afterEach } from 'vitest'
import type { EngineHttp } from '../engine-api/http'
import type { InboxItem } from '../../shared/inbox'
import type { InboxStore } from './store'
import { CronPoller } from './cron-poller'

interface Job { id: string; name?: string; enabled?: boolean; last_run_at?: string | null; profile?: string }
interface Run { id: string; is_active?: boolean; title?: string; preview?: string | null; started_at?: number; ended_at?: number | null; last_active?: number }

function setup() {
  let jobs: Job[] | Error = []
  let runs: Record<string, Run[] | Error> = {}
  const calls: Array<[string, Record<string, unknown> | undefined]> = []
  const http = {
    get: vi.fn(async (path: string, query?: Record<string, unknown>) => {
      calls.push([path, query])
      if (path === '/api/cron/jobs') {
        if (jobs instanceof Error) throw jobs
        return jobs
      }
      const m = /^\/api\/cron\/jobs\/(.+)\/runs$/.exec(path)
      if (m) {
        const r = runs[m[1]] ?? []
        if (r instanceof Error) throw r
        return { runs: r }
      }
      throw new Error('unexpected ' + path)
    })
  } as unknown as EngineHttp
  const cursors: Record<string, string> = {}
  const items: InboxItem[] = []
  const dismissed = new Set<string>()
  const store = {
    items: () => items,
    isDismissed: (k: string) => dismissed.has(k),
    resolve: (k: string) => { const i = items.findIndex((x) => x.key === k); if (i >= 0) items.splice(i, 1) },
    cronCursor: (j: string) => cursors[j],
    setCronCursor: (j: string, r: string) => { cursors[j] = r },
    upsertCron: (i: InboxItem) => {
      const idx = items.findIndex((x) => x.key === i.key)
      if (idx >= 0) {
        const esc = !!i.escalated && !items[idx].escalated
        items[idx] = i
        return esc
      }
      items.push(i)
      return true
    }
  } as unknown as InboxStore
  return {
    http, store, cursors, items, calls, dismissed,
    setJobs: (j: Job[] | Error) => { jobs = j },
    setRuns: (r: Record<string, Run[] | Error>) => { runs = r }
  }
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

describe('CronPoller', () => {
  it('first poll sets baseline without items', async () => {
    const s = setup()
    s.setJobs([{ id: 'j1', name: 'Daily', last_run_at: '2026-01-01T00:00:00Z', profile: 'default' }])
    s.setRuns({ j1: [{ id: 'r2', ended_at: 20 }, { id: 'r1', ended_at: 10 }] })
    const p = new CronPoller(s.http, s.store)
    expect(await p.pollOnce()).toEqual([])
    expect(s.cursors.j1).toBe('r2')
    expect(s.calls[0]).toEqual(['/api/cron/jobs', { profile: 'all' }])
    expect(s.calls[1]).toEqual(['/api/cron/jobs/j1/runs', { profile: 'default', limit: 5 }])
  })

  it('new finished run becomes cron item', async () => {
    const s = setup()
    s.cursors.j1 = 'r1'
    s.setJobs([{ id: 'j1', name: 'Daily', last_run_at: 'a', profile: 'p' }])
    s.setRuns({ j1: [{ id: 'r2', preview: 'ok done', ended_at: 20.7, last_active: 25 }, { id: 'r1', ended_at: 10 }] })
    const p = new CronPoller(s.http, s.store)
    const out = await p.pollOnce()
    expect(out).toEqual([{ key: 'cron:j1:r2', kind: 'cron', title: 'Daily', who: 'cron', jobId: 'j1', runId: 'r2', summary: 'ok done', at: 20 }])
    expect(s.cursors.j1).toBe('r2')
  })

  it('processes oldest-first, falls back to last_active, marks failures as kind failed', async () => {
    const s = setup()
    s.cursors.j1 = 'r0'
    s.setJobs([{ id: 'j1', last_run_at: 'a' }])
    s.setRuns({ j1: [
      { id: 'r2', title: 'Cron failed', preview: 'boom', last_active: 30 },
      { id: 'r1', preview: 'fine', started_at: 5, last_active: 8 }
    ] })
    const out = await new CronPoller(s.http, s.store).pollOnce()
    expect(out.map((i) => i.runId)).toEqual(['r1', 'r2'])
    expect(out[0].at).toBe(8)
    expect(out[1]).toMatchObject({ key: 'cron:j1:r2', kind: 'failed', summary: 'boom', who: 'cron', jobId: 'j1' })
    expect(out[0].kind).toBe('cron')
    expect(out[0].title).toBe('j1')
  })

  it('active run (is_active true) is not an item until finished', async () => {
    const s = setup()
    s.cursors.j1 = 'r1'
    s.setJobs([{ id: 'j1', name: 'D', last_run_at: 'a' }])
    s.setRuns({ j1: [{ id: 'r2', is_active: true, last_active: 20 }, { id: 'r1', ended_at: 10 }] })
    const p = new CronPoller(s.http, s.store)
    expect(await p.pollOnce()).toEqual([])
    expect(s.cursors.j1).toBe('r1')
    s.setJobs([{ id: 'j1', name: 'D', last_run_at: 'b' }])
    s.setRuns({ j1: [{ id: 'r2', is_active: false, ended_at: 22 }, { id: 'r1', ended_at: 10 }] })
    const out = await p.pollOnce()
    expect(out.map((i) => i.runId)).toEqual(['r2'])
    expect(s.cursors.j1).toBe('r2')
  })

  it('run active while last_run_at stays unchanged is picked up once finished', async () => {
    const s = setup()
    s.cursors.j1 = 'r1'
    s.setJobs([{ id: 'j1', name: 'D', last_run_at: 'b' }])
    s.setRuns({ j1: [{ id: 'r2', is_active: true, last_active: 20 }, { id: 'r1', ended_at: 10 }] })
    const p = new CronPoller(s.http, s.store)
    expect(await p.pollOnce()).toEqual([])
    s.setRuns({ j1: [{ id: 'r2', is_active: false, ended_at: 22 }, { id: 'r1', ended_at: 10 }] })
    expect((await p.pollOnce()).map((i) => i.runId)).toEqual(['r2'])
    expect(s.cursors.j1).toBe('r2')
  })

  it('baseline with only an active run is retried until finished', async () => {
    const s = setup()
    s.setJobs([{ id: 'j1', last_run_at: 'a' }])
    s.setRuns({ j1: [{ id: 'r1', is_active: true }] })
    const p = new CronPoller(s.http, s.store)
    await p.pollOnce()
    s.setRuns({ j1: [{ id: 'r1', ended_at: 5 }] })
    expect((await p.pollOnce()).map((i) => i.runId)).toEqual(['r1'])
  })

  it('at falls back to injected now when run has no timestamps', async () => {
    const s = setup()
    s.cursors.j1 = 'r0'
    s.setJobs([{ id: 'j1', last_run_at: 'a' }])
    s.setRuns({ j1: [{ id: 'r1' }] })
    const out = await new CronPoller(s.http, s.store, 1000, () => 1_700_000_500_900).pollOnce()
    expect(out[0].at).toBe(1_700_000_500)
  })

  it('a later successful run clears the earlier failure', async () => {
    const s = setup()
    s.cursors.j1 = 'r0'
    s.setJobs([{ id: 'j1', last_run_at: 'a' }])
    s.setRuns({ j1: [{ id: 'r1', title: 'Cron failed', ended_at: 10 }] })
    const p = new CronPoller(s.http, s.store)
    await p.pollOnce()
    expect(s.items.map((i) => i.key)).toEqual(['cron:j1:r1'])
    s.setJobs([{ id: 'j1', last_run_at: 'b' }])
    s.setRuns({ j1: [{ id: 'r2', title: 'ok', ended_at: 20 }, { id: 'r1', title: 'Cron failed', ended_at: 10 }] })
    await p.pollOnce()
    expect(s.items.map((i) => i.key)).toEqual(['cron:j1:r2'])
  })

  it('two failed runs in a row escalate the newest', async () => {
    const s = setup()
    s.cursors.j1 = 'r0'
    s.setJobs([{ id: 'j1', last_run_at: 'a' }])
    s.setRuns({ j1: [{ id: 'r1', title: 'Cron failed', ended_at: 10 }] })
    const p = new CronPoller(s.http, s.store)
    const first = await p.pollOnce()
    expect(first[0].escalated).toBeUndefined()
    s.setJobs([{ id: 'j1', last_run_at: 'b' }])
    s.setRuns({ j1: [{ id: 'r2', title: 'Cron failed', ended_at: 20 }, { id: 'r1', title: 'Cron failed', ended_at: 10 }] })
    const out = await p.pollOnce()
    expect(out).toEqual([expect.objectContaining({ key: 'cron:j1:r2', kind: 'failed', escalated: true })])
    expect(s.items.find((i) => i.key === 'cron:j1:r1')?.escalated).toBeUndefined()
  })

  it('a repeated failure of the same job stays one item', async () => {
    const s = setup()
    s.cursors.j1 = 'r0'
    s.setJobs([{ id: 'j1', last_run_at: 'a' }])
    s.setRuns({ j1: [{ id: 'r1', title: 'Cron failed', ended_at: 10 }] })
    const p = new CronPoller(s.http, s.store)
    await p.pollOnce()
    s.setJobs([{ id: 'j1', last_run_at: 'b' }])
    s.setRuns({ j1: [{ id: 'r2', title: 'Cron failed', ended_at: 20 }, { id: 'r1', title: 'Cron failed', ended_at: 10 }] })
    await p.pollOnce()
    expect(s.items.filter((i) => i.kind === 'failed').map((i) => i.key)).toEqual(['cron:j1:r2'])
  })

  it('a dismissed escalated failure is not re-added on the first poll after a restart', async () => {
    const s = setup()
    s.cursors.j1 = 'r2'
    s.dismissed.add('cron:j1:r2')
    s.setJobs([{ id: 'j1', last_run_at: 'b' }])
    s.setRuns({ j1: [{ id: 'r2', title: 'Cron failed', ended_at: 20 }, { id: 'r1', title: 'Cron failed', ended_at: 10 }] })
    expect(await new CronPoller(s.http, s.store).pollOnce()).toEqual([])
    expect(s.items).toEqual([])
  })

  it('disabled jobs are skipped', async () => {
    const s = setup()
    s.setJobs([{ id: 'j1', enabled: false, last_run_at: 'a' }])
    s.setRuns({ j1: [{ id: 'r1', ended_at: 1 }] })
    expect(await new CronPoller(s.http, s.store).pollOnce()).toEqual([])
    expect(s.calls.length).toBe(1)
    expect(s.cursors.j1).toBeUndefined()
  })

  it('only fetches runs when last_run_at changed', async () => {
    const s = setup()
    s.setJobs([{ id: 'j1', last_run_at: 'a' }])
    s.setRuns({ j1: [{ id: 'r1', ended_at: 1 }] })
    const p = new CronPoller(s.http, s.store)
    await p.pollOnce()
    const n = s.calls.length
    await p.pollOnce()
    expect(s.calls.length).toBe(n + 1) // only jobs list
  })

  it('treats all finished runs as new when cursor id not in list', async () => {
    const s = setup()
    s.cursors.j1 = 'gone'
    s.setJobs([{ id: 'j1', last_run_at: 'a' }])
    s.setRuns({ j1: [{ id: 'r2', ended_at: 2 }, { id: 'r1', ended_at: 1 }] })
    expect((await new CronPoller(s.http, s.store).pollOnce()).length).toBe(2)
  })

  it('job fetch error does not throw and keeps cursors', async () => {
    const s = setup()
    s.cursors.j1 = 'r1'
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    s.setJobs(new Error('down'))
    const p = new CronPoller(s.http, s.store)
    expect(await p.pollOnce()).toEqual([])
    expect(s.cursors.j1).toBe('r1')
    // per-job error does not stop other jobs
    s.setJobs([{ id: 'bad', last_run_at: 'a' }, { id: 'j2', name: 'Two', last_run_at: 'a' }])
    s.cursors.j2 = 'x'
    s.setRuns({ bad: new Error('500'), j2: [{ id: 'y', ended_at: 3 }] })
    const out = await p.pollOnce()
    expect(out.map((i) => i.key)).toEqual(['cron:j2:y'])
  })

  it('concurrent pollOnce calls share one poll', async () => {
    const s = setup()
    s.setJobs([])
    const p = new CronPoller(s.http, s.store)
    const [a, b] = await Promise.all([p.pollOnce(), p.pollOnce()])
    expect(a).toBe(b)
    expect(s.calls.length).toBe(1)
  })

  it('start/stop drive the interval', async () => {
    vi.useFakeTimers()
    const s = setup()
    s.setJobs([])
    const p = new CronPoller(s.http, s.store, 1000)
    p.start()
    p.start()
    await vi.advanceTimersByTimeAsync(3000)
    expect(s.calls.length).toBe(3)
    p.stop()
    await vi.advanceTimersByTimeAsync(3000)
    expect(s.calls.length).toBe(3)
  })
  it("emits 'items' for new items from interval polls, never for empty polls", async () => {
    vi.useFakeTimers()
    const s = setup()
    s.cursors.j1 = 'r1'
    s.setJobs([{ id: 'j1', name: 'D', last_run_at: 'a' }])
    s.setRuns({ j1: [{ id: 'r1', ended_at: 10 }] })
    const p = new CronPoller(s.http, s.store, 1000)
    const seen: InboxItem[][] = []
    p.on('items', (i: InboxItem[]) => seen.push(i))
    p.start()
    await vi.advanceTimersByTimeAsync(1000)
    expect(seen).toEqual([])
    s.setJobs([{ id: 'j1', name: 'D', last_run_at: 'b' }])
    s.setRuns({ j1: [{ id: 'r2', ended_at: 20 }, { id: 'r1', ended_at: 10 }] })
    await vi.advanceTimersByTimeAsync(1000)
    p.stop()
    expect(seen.map((b) => b.map((i) => i.runId))).toEqual([['r2']])
  })
})

it('CronPoller tells of each poll, also of one that failed', async () => {
  const s = setup()
  const polled = vi.fn()
  const p = new CronPoller(s.http, s.store).on('polled', polled)
  await p.pollOnce()
  s.setJobs(new Error('down'))
  vi.spyOn(console, 'warn').mockImplementationOnce(() => undefined)
  await p.pollOnce()
  expect(polled).toHaveBeenCalledTimes(2)
})

describe('CronPoller and shares', () => {
  it('does not look at a share job, still at one of share-anna', async () => {
    const s = setup()
    s.cursors.a = 'r0'
    s.cursors.b = 'r0'
    s.setJobs([
      { id: 'a', last_run_at: 'x', profile: 'share-0123456789abcdef' },
      { id: 'b', last_run_at: 'x', profile: 'share-anna' }
    ])
    s.setRuns({ a: [{ id: 'r1', preview: 'p', ended_at: 1 }], b: [{ id: 'r1', preview: 'p', ended_at: 1 }] })
    const out = await new CronPoller(s.http, s.store).pollOnce()
    expect(out.map((i) => i.jobId)).toEqual(['b'])
    expect(s.calls.some(([path]) => path.includes('/a/'))).toBe(false)
  })
})
