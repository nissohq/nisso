// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { MISSED_GRACE_MS, missedRuns, onlineTracker, type HeldJob } from './cron-missed'

const MIN = 60_000
/** Local wall clock (the schedules are read in local time). */
const at = (day: number, h: number, m = 0) => new Date(2026, 11, day, h, m).getTime()
const daily = (over: Partial<HeldJob> = {}): HeldJob => ({ profile: 'kuto', uid: 'm1', schedule: '0 9 * * *', ownerPaused: false, lastRun: at(18, 9), ...over })

describe('missedRuns (spec 2026-12-18 decision 3)', () => {
  it('the grace is 10 minutes unless the job says its own', () => {
    expect(MISSED_GRACE_MS).toBe(10 * MIN)
  })

  it('the home seen recently: nothing is missed', () => {
    expect(missedRuns({ jobs: [daily()], homeSeenAt: at(19, 9, 29), now: at(19, 9, 30) })).toEqual([])
  })

  it('the home unseen since before the run time, and the grace is over: one item, with the latest missed time', () => {
    // Daily at 9: the home was last seen at 8:00.
    expect(missedRuns({ jobs: [daily()], homeSeenAt: at(19, 8), now: at(19, 9, 5) })).toEqual([])
    expect(missedRuns({ jobs: [daily()], homeSeenAt: at(19, 8), now: at(19, 9, 11) })).toEqual([{ profile: 'kuto', uid: 'm1', due: at(19, 9) }])
    // Every hour, the home away for more than one interval plus the grace: three runs missed, one item for the last.
    const hourly = daily({ schedule: 'every 60m', lastRun: at(19, 6) })
    expect(missedRuns({ jobs: [hourly], homeSeenAt: at(19, 6, 5), now: at(19, 9, 30) })).toEqual([{ profile: 'kuto', uid: 'm1', due: at(19, 9) }])
    // A run the home made after it was last seen counts: its next run is not past yet.
    expect(missedRuns({ jobs: [daily({ lastRun: at(19, 9) })], homeSeenAt: at(19, 8), now: at(19, 9, 30) })).toEqual([])
    // Never seen: nothing can be told.
    expect(missedRuns({ jobs: [daily()], homeSeenAt: null, now: at(19, 12) })).toEqual([])
  })

  it("the job's own grace", () => {
    const j = daily({ graceMinutes: 30 })
    expect(missedRuns({ jobs: [j], homeSeenAt: at(19, 8), now: at(19, 9, 20) })).toEqual([])
    expect(missedRuns({ jobs: [j], homeSeenAt: at(19, 8), now: at(19, 9, 31) })).toEqual([{ profile: 'kuto', uid: 'm1', due: at(19, 9) }])
  })

  it("a job the owner paused, or a finished one-shot: none", () => {
    expect(missedRuns({ jobs: [daily({ ownerPaused: true })], homeSeenAt: at(19, 8), now: at(19, 12) })).toEqual([])
    expect(missedRuns({ jobs: [daily({ done: true })], homeSeenAt: at(19, 8), now: at(19, 12) })).toEqual([])
    const once = (lastRun: number | null): HeldJob => daily({ schedule: new Date(at(19, 9)).toISOString(), lastRun })
    expect(missedRuns({ jobs: [once(at(19, 9, 1))], homeSeenAt: at(19, 8), now: at(19, 12) })).toEqual([])
    // A one-shot not run yet is missed like any job.
    expect(missedRuns({ jobs: [once(null)], homeSeenAt: at(19, 8), now: at(19, 12) })).toEqual([{ profile: 'kuto', uid: 'm1', due: at(19, 9) }])
  })

  it('a missed time acted on here is not missed again; the next one is', () => {
    const j = daily({ handled: at(19, 9) })
    expect(missedRuns({ jobs: [j], homeSeenAt: at(19, 8), now: at(19, 18) })).toEqual([])
    expect(missedRuns({ jobs: [j], homeSeenAt: at(19, 8), now: at(20, 9, 11) })).toEqual([{ profile: 'kuto', uid: 'm1', due: at(20, 9) }])
  })

  it('an open item stays while the home is back without a newer run; it goes as soon as a newer run comes from the home', () => {
    const open = daily({ open: at(19, 9) })
    // The home came back at 10:00: its next run is tomorrow, the missed one stays to be run here.
    expect(missedRuns({ jobs: [open], homeSeenAt: at(19, 10), now: at(19, 10, 1) })).toEqual([{ profile: 'kuto', uid: 'm1', due: at(19, 9) }])
    // A run of the home after the missed time.
    expect(missedRuns({ jobs: [daily({ open: at(19, 9), lastRun: at(19, 10) })], homeSeenAt: at(19, 10), now: at(19, 10, 1) })).toEqual([])
    // Seen again, even past the next run time: only a run the home tells of clears it (spec: "a newer run").
    expect(missedRuns({ jobs: [open], homeSeenAt: at(20, 9, 11), now: at(20, 9, 12) })).toEqual([{ profile: 'kuto', uid: 'm1', due: at(19, 9) }])
    // The home's published last run covers the missed time (it ran late, after it came back).
    expect(missedRuns({ jobs: [daily({ open: at(19, 9), lastRun: at(19, 9) })], homeSeenAt: at(19, 10), now: at(19, 10, 1) })).toEqual([])
    // Acted on here.
    expect(missedRuns({ jobs: [daily({ open: at(19, 9), handled: at(19, 9) })], homeSeenAt: at(19, 10), now: at(19, 10, 1) })).toEqual([])
    // Paused by the owner meanwhile.
    expect(missedRuns({ jobs: [daily({ open: at(19, 9), ownerPaused: true })], homeSeenAt: at(19, 8), now: at(19, 10) })).toEqual([])
  })

  it('one item per job: a later missed time replaces the earlier one', () => {
    const open = daily({ open: at(19, 9) })
    expect(missedRuns({ jobs: [open], homeSeenAt: at(19, 8), now: at(20, 9, 11) })).toEqual([{ profile: 'kuto', uid: 'm1', due: at(20, 9) }])
    expect(missedRuns({ jobs: [open, daily({ uid: 'm2', schedule: '30 9 * * *' })], homeSeenAt: at(19, 8), now: at(19, 9, 45) })).toEqual([
      { profile: 'kuto', uid: 'm1', due: at(19, 9) },
      { profile: 'kuto', uid: 'm2', due: at(19, 9, 30) }
    ])
  })

  it('the other machine not reached: raised only while this one is online, and online for one grace past the due time', () => {
    const w = (onlineSince: number | null) => ({ reached: false, onlineSince })
    // Online since early: the VPS away at 9, the Mac is told at 9:11.
    expect(missedRuns({ jobs: [daily()], homeSeenAt: at(19, 8), now: at(19, 9, 11), watch: w(at(19, 7)) })).toEqual([{ profile: 'kuto', uid: 'm1', due: at(19, 9) }])
    // Offline itself (it cannot tell the other one down from itself cut off): nothing new; what is open stays.
    expect(missedRuns({ jobs: [daily()], homeSeenAt: at(19, 8), now: at(19, 12), watch: w(null) })).toEqual([])
    expect(missedRuns({ jobs: [daily({ open: at(19, 9) })], homeSeenAt: at(19, 8), now: at(20, 12), watch: w(null) })).toEqual([{ profile: 'kuto', uid: 'm1', due: at(19, 9) }])
    // Woke (or came online) a minute ago, the due time passed while it slept: one grace after the wake first.
    expect(missedRuns({ jobs: [daily()], homeSeenAt: at(19, 8), now: at(19, 11, 1), watch: w(at(19, 11)) })).toEqual([])
    expect(missedRuns({ jobs: [daily()], homeSeenAt: at(19, 8), now: at(19, 11, 11), watch: w(at(19, 11)) })).toEqual([{ profile: 'kuto', uid: 'm1', due: at(19, 9) }])
    // This pass reached the other machine: as without a watch.
    expect(missedRuns({ jobs: [daily()], homeSeenAt: at(19, 8), now: at(19, 9, 11), watch: { reached: true, onlineSince: null } })).toEqual([{ profile: 'kuto', uid: 'm1', due: at(19, 9) }])
  })

  it('online since: from the start when online; reset only by going offline or a sleep, never by a long pass', () => {
    const t = onlineTracker(at(19, 8), true)
    expect(t.since()).toBe(at(19, 8))
    // A pass that waits minutes on a VPS that does not answer is no sleep.
    expect(t.sample(at(19, 8, 4), true)).toBe(at(19, 8))
    expect(t.sample(at(19, 8, 5), false)).toBeNull()
    expect(t.sample(at(19, 8, 6), true)).toBe(at(19, 8, 6))
    t.suspend()
    expect(t.since()).toBeNull()
    t.resume(at(19, 11), true)
    expect(t.since()).toBe(at(19, 11))
    t.suspend()
    t.resume(at(19, 12), false)
    expect(t.since()).toBeNull()
    expect(onlineTracker(at(19, 8), false).since()).toBeNull()
  })

  it('awake and online while the VPS hangs, each pass longer than 2 min: the missed run is still told after its grace', () => {
    const t = onlineTracker(at(19, 7), true)
    let now = at(19, 7)
    let told: unknown[] = []
    while (now < at(19, 9, 12)) {
      now += 3 * MIN
      told = missedRuns({ jobs: [daily()], homeSeenAt: at(19, 7), now, watch: { reached: false, onlineSince: t.sample(now, true) } })
    }
    expect(told).toEqual([{ profile: 'kuto', uid: 'm1', due: at(19, 9) }])
  })

  it('an unreadable schedule is never missed', () => {
    expect(missedRuns({ jobs: [daily({ schedule: 'whenever' })], homeSeenAt: at(19, 8), now: at(19, 12) })).toEqual([])
  })
})
