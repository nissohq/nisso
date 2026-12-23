import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { asksSomething, isBrowserTool, TabTidy, TIDY_ASKED_MS, TIDY_DONE_MS, TIDY_QUIET_MS, TIDY_WATCH_MS } from './tidy'

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

function setup() {
  const closed: string[] = []
  const running = new Set<string>()
  const busy = new Set<string>()
  const job: { runs: boolean | null; waits: boolean } = { runs: false, waits: false }
  const jobRuns = vi.fn(async () => {
    if (job.runs === null) throw new Error('engine away')
    return job.runs
  })
  const t = new TabTidy({ jobRuns, waits: () => job.waits, close: (p) => void closed.push(p), busy: (p) => busy.has(p), running: (id) => running.has(id) })
  /** A turn that uses the browser once. */
  const turn = (id: string, waits = false, profile = 'mira') => {
    running.add(id)
    t.toolStart(profile, id, 't1')
    t.command(profile)
    t.toolEnd(profile, id, 't1')
    running.delete(id)
    t.turnEnd(profile, id, waits)
  }
  return { t, closed, running, busy, turn, job, jobRuns }
}

describe('TabTidy', () => {
  it('closes a minute after the turn that used the browser, once', () => {
    const { closed, turn } = setup()
    turn('c1')
    vi.advanceTimersByTime(TIDY_DONE_MS - 1)
    expect(closed).toEqual([])
    vi.advanceTimersByTime(1)
    expect(closed).toEqual(['mira'])
    vi.advanceTimersByTime(TIDY_ASKED_MS)
    expect(closed).toEqual(['mira'])
  })

  it('keeps the page while the bot waits for an answer, also when another conversation is done', () => {
    const { closed, turn } = setup()
    turn('c1', true)
    turn('c2')
    vi.advanceTimersByTime(TIDY_ASKED_MS - 1)
    expect(closed).toEqual([])
    vi.advanceTimersByTime(1)
    expect(closed).toEqual(['mira'])
  })

  it('the answer starts a new turn: nothing closes under it', () => {
    const { t, closed, running, turn } = setup()
    turn('c1')
    running.add('c1')
    vi.advanceTimersByTime(TIDY_QUIET_MS * 3)
    expect(closed).toEqual([])
    running.delete('c1')
    t.turnEnd('mira', 'c1', false)
    vi.advanceTimersByTime(TIDY_DONE_MS)
    expect(closed).toEqual(['mira'])
  })

  it('a turn without the browser does not matter', () => {
    const { t, closed, turn } = setup()
    turn('c1', true)
    t.turnEnd('mira', 'other', false)
    vi.advanceTimersByTime(TIDY_DONE_MS * 2)
    expect(closed).toEqual([])
  })

  it('work without a turn: ten minutes after its last command', () => {
    const { t, closed } = setup()
    t.command('mira')
    vi.advanceTimersByTime(TIDY_QUIET_MS - 1)
    t.command('mira')
    vi.advanceTimersByTime(TIDY_QUIET_MS - 1)
    expect(closed).toEqual([])
    vi.advanceTimersByTime(1)
    expect(closed).toEqual(['mira'])
  })

  it('a finished turn does not close the page of a job that works beside it', () => {
    const { t, closed, turn } = setup()
    t.command('mira')
    turn('c1')
    vi.advanceTimersByTime(TIDY_DONE_MS)
    expect(closed).toEqual([])
    vi.advanceTimersByTime(TIDY_QUIET_MS)
    expect(closed).toEqual(['mira'])
  })

  it('a job: closes a minute after it ends, however long it leaves the page alone', async () => {
    const { t, closed, job } = setup()
    job.runs = true
    t.command('mira')
    await vi.advanceTimersByTimeAsync(TIDY_QUIET_MS * 3)
    expect(closed).toEqual([])
    job.runs = false
    await vi.advanceTimersByTimeAsync(TIDY_WATCH_MS)
    // The engine's own clean-up after the end is no new work.
    t.command('mira')
    await vi.advanceTimersByTimeAsync(TIDY_DONE_MS - 1)
    expect(closed).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(closed).toEqual(['mira'])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('a job that asked something keeps its page for half an hour', async () => {
    const { t, closed, job } = setup()
    job.runs = true
    t.command('mira')
    await vi.advanceTimersByTimeAsync(0)
    job.runs = false
    job.waits = true
    await vi.advanceTimersByTimeAsync(TIDY_WATCH_MS + TIDY_ASKED_MS - 1)
    expect(closed).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(closed).toEqual(['mira'])
  })

  it('an engine that does not answer is not a finished job', async () => {
    const { t, closed, job } = setup()
    job.runs = true
    t.command('mira')
    await vi.advanceTimersByTimeAsync(0)
    job.runs = null
    await vi.advanceTimersByTimeAsync(TIDY_WATCH_MS + TIDY_DONE_MS * 2)
    expect(closed).toEqual([])
    await vi.advanceTimersByTimeAsync(TIDY_QUIET_MS)
    expect(closed).toEqual(['mira'])
  })

  it('a conversation alone never asks the engine about jobs', async () => {
    const { turn, jobRuns } = setup()
    turn('c1')
    await vi.advanceTimersByTimeAsync(TIDY_DONE_MS)
    expect(jobRuns).not.toHaveBeenCalled()
  })

  it('waits while the owner drives or is asked to take over', () => {
    const { closed, busy, turn } = setup()
    busy.add('mira')
    turn('c1')
    vi.advanceTimersByTime(TIDY_DONE_MS * 5)
    expect(closed).toEqual([])
    busy.clear()
    vi.advanceTimersByTime(TIDY_DONE_MS)
    expect(closed).toEqual(['mira'])
  })

  it('a deleted bot leaves no timer', () => {
    const { t, turn } = setup()
    turn('c1')
    t.forget('mira')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('tool names and questions', () => {
    expect(isBrowserTool('browser_exec')).toBe(true)
    expect(isBrowserTool('mcp:browser_cdp')).toBe(true)
    expect(isBrowserTool('request_takeover')).toBe(false)
    expect(isBrowserTool(undefined)).toBe(false)
    expect(asksSomething('The form is filled in.\n\n**Shall I send it?**')).toBe(true)
    expect(asksSomething('Send it? Say yes.')).toBe(true)
    expect(asksSomething('Why? Because.\n\nDone.')).toBe(false)
    expect(asksSomething('Done: https://a.test/?q=1')).toBe(false)
    expect(asksSomething(undefined)).toBe(false)
  })
})
