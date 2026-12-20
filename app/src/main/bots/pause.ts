import { adminErrorCode, adminErrorDetail, adminErrorText } from '../../shared/admin'
import { tMain } from '../i18n'
import type { PauseOutcome } from '../../shared/bots'
import type { CronJob } from '../../shared/cron'
import type { BotDeps } from './deps'
import { assertNotDefault } from './guard'
import { lifeOf } from './lifecycle'

const text = (e: unknown): string => adminErrorText(e, (k, o) => tMain(k, o)) || tMain('errors.common.unknown')
const fail = (reason: 'live-session' | 'refused' | 'http', e: unknown): PauseOutcome => {
  const detail = adminErrorDetail(e)
  return { ok: false, reason, message: text(e), ...(detail ? { detail } : {}) }
}

/** How long a pause / resume waits for `/api/profiles` to show the gateway's new state. */
export const VERIFY_POLLS = 20
export const VERIFY_MS = 500

/** Guard + default check; `null` = go on. */
async function refused(d: BotDeps, name: string): Promise<PauseOutcome | null> {
  try {
    assertNotDefault(name)
    await d.guard()
    return null
  } catch (e) {
    return { ok: false, reason: 'refused', message: text(e) }
  }
}

/** Not switched off by hand: a job the user paused stays out of the pause, so the resume never switches it on. */
const running = (j: CronJob, name: string): boolean => j.enabled === true && j.state !== 'paused' && (!j.profile || j.profile === name)

const without = (rec: Record<string, { at: number; jobs: string[] }>, name: string) => Object.fromEntries(Object.entries(rec).filter(([n]) => n !== name))

/**
 * `/api/gateway/stop|start` only spawns `hermes gateway <verb>`: the child can still refuse. Polls `/api/profiles`
 * until the bot's gateway reports `want`; false = it did not within ~10 s (or the list could not be read).
 */
async function gatewayReaches(d: BotDeps, name: string, want: boolean): Promise<boolean> {
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  for (let i = 0; i < VERIFY_POLLS; i++) {
    try {
      const p = (await d.admin.profiles()).find((x) => x.name === name)
      if (!p) return false
      if ((p.gatewayRunning === true) === want) return true
    } catch {
      /* try again */
    }
    await sleep(VERIFY_MS)
  }
  return false
}

/** One pause / resume per bot at a time: a second click (panel and header menu, or Undo while the pause
 * is still running) waits for the first, so the stored job list is never overwritten by a shorter one. */
const inFlight = new Map<string, Promise<unknown>>()
function serial<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const prev = inFlight.get(name) ?? Promise.resolve()
  const next = prev.catch(() => undefined).then(fn)
  inFlight.set(name, next)
  void next
    .catch(() => undefined)
    .finally(() => {
      if (inFlight.get(name) === next) inFlight.delete(name)
    })
  return next
}

/**
 * Pause = the bot's gateway stops (a multiplexer parks it) and its enabled cron jobs pause; the app remembers which.
 * A live session (409) stops everything before anything changed. The pause is stored only once the stop was accepted;
 * when the gateway still reports running after ~10 s, the pause is kept but the outcome warns about it.
 */
export function pauseBot(d: BotDeps, name: string, interrupt = false): Promise<PauseOutcome> {
  return serial(name, () => pauseNow(d, name, interrupt))
}

async function pauseNow(d: BotDeps, name: string, interrupt: boolean): Promise<PauseOutcome> {
  const no = await refused(d, name)
  if (no) return no
  const stored = d.prefs.get().pausedBots[name]
  if (stored) return { ok: true, life: lifeOf(name, stored, false) }
  try {
    await d.admin.gatewayStop(name, interrupt)
  } catch (e) {
    const code = adminErrorCode(e)
    if (code === 'conflict' && !interrupt) return fail('live-session', e)
    return fail(code === 'refused' ? 'refused' : 'http', e)
  }
  const stopped = await gatewayReaches(d, name, false)
  const paused: string[] = []
  const failed: string[] = []
  let listError: string | null = null
  try {
    const jobs = await d.cron.cronJobs(name)
    for (const j of jobs.filter((x) => running(x, name))) {
      try {
        await d.cron.cronPause(j.id, name)
        paused.push(j.id)
      } catch (e) {
        failed.push(tMain('bots.pause.jobFailed', { name: j.name || j.id, error: text(e) }))
      }
    }
  } catch (e) {
    listError = text(e)
  }
  // Union with whatever is stored by now, so no paused job is ever forgotten (it would never resume).
  const before = d.prefs.get().pausedBots[name]?.jobs ?? []
  const entry = { at: (d.now ?? Date.now)(), jobs: [...new Set([...before, ...paused])] }
  d.prefs.set({ pausedBots: { ...d.prefs.get().pausedBots, [name]: entry } })
  if (listError) return { ok: false, reason: 'http', message: tMain('bots.pause.listUnreadable', { error: listError }) }
  if (failed.length) return { ok: false, reason: 'http', message: tMain('bots.pause.jobsStillRunning', { jobs: failed.join(', ') }) }
  const life = lifeOf(name, entry, !stopped)
  if (!stopped) return { ok: true, life, warn: tMain('bots.pause.stillRunning') }
  return { ok: true, life }
}

/** Reverses exactly what `pauseBot` did: gateway start (already served is fine), then only the stored jobs resume. */
export function resumeBot(d: BotDeps, name: string): Promise<PauseOutcome> {
  return serial(name, () => resumeNow(d, name))
}

async function resumeNow(d: BotDeps, name: string): Promise<PauseOutcome> {
  const no = await refused(d, name)
  if (no) return no
  const entry = d.prefs.get().pausedBots[name]
  let already = false
  let refusal: string | null = null
  try {
    already = (await d.admin.gatewayStart(name)).already
  } catch (e) {
    // The engine refusing the start (e.g. no host gateway) would leave the bot paused for good: the pause is still
    // undone, and the outcome says why its scheduled jobs may not run. Any other failure keeps the pause to retry.
    if (adminErrorCode(e) !== 'refused') return fail('http', e)
    refusal = text(e)
  }
  const up = refusal === null && (already || (await gatewayReaches(d, name, true)))
  const left: string[] = []
  const failed: string[] = []
  for (const id of entry?.jobs ?? []) {
    try {
      await d.cron.cronResume(id, name)
    } catch (e) {
      if (adminErrorCode(e) === 'notfound') continue // deleted meanwhile
      left.push(id)
      failed.push(tMain('bots.pause.resumeJobFailed', { id, error: text(e) }))
    }
  }
  const rest = without(d.prefs.get().pausedBots, name)
  if (left.length && entry) {
    const kept = { at: entry.at, jobs: left }
    d.prefs.set({ pausedBots: { ...rest, [name]: kept } })
    return { ok: false, reason: 'http', message: tMain('bots.pause.jobsNotResumed', { jobs: failed.join(', ') }) }
  }
  if (entry) d.prefs.set({ pausedBots: rest })
  const life = lifeOf(name, undefined, up)
  if (refusal) return { ok: true, life, warn: tMain('bots.pause.gatewayRefused', { reason: refusal }) }
  if (!up) return { ok: true, life, warn: tMain('bots.pause.gatewayNotUp') }
  return { ok: true, life }
}
