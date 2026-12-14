/** When a phase that failed is worth another try, how often, and after how long. */
import { decodeError, LocalizedError } from '../../shared/i18n/errors'
import { AuthRequiredError, ServerUnreachableError } from '../engine-api/auth'
import { EngineHttpError } from '../engine-api/http'
import type { Journal } from './journal'
import type { PhaseReport } from './result'
import { WriterStopped } from './stage'
import { SPACE_MIN } from './write-conversations'

const MINUTE = 60_000
/** Between the tries; the last one for all that follow. */
const PAUSES_MS = [5_000, 15_000, MINUTE, 2 * MINUTE, 5 * MINUTE, 10 * MINUTE]
/** Of a try during which the engine went down. Only for the journal. */
export const ENGINE_FELL = 'importer.engineFell'
/** After so many for one and the same reason without getting any further, the phase is given up: about half an hour, and a day
 * for a full disk, which only the user can do something about. The engine itself is not started again after five falls in a
 * short time, so what brings it down has to end before. Waiting for an engine that is away does not count at all. */
const MAX_TRIES = 8
const MAX_TRIES_BY_CODE: Record<string, number> = { 'importer.diskFull': 150, [ENGINE_FELL]: 3 }

/** Trying again is no use with these. An engine that is too old is replaced at a start of the app only. */
const FINAL = new Set(['importer.engineTooOld', 'importer.noSource', 'importer.noAgent', 'importer.newerVersion', 'importer.unreadable'])
/** These can pass, also when no writer says so. */
const PASSING = new Set(['importer.engineMissing', 'importer.conversationsFailed'])

/** The code to wait with, or null when the error will be the same the next time. The engine is up. */
export async function passingFault(e: unknown, freeSpace: () => Promise<number>): Promise<string | null> {
  const code = decodeError(e)?.code ?? ''
  if (FINAL.has(code)) return null
  // A full disk shows as all kinds of errors.
  if (code === 'importer.diskFull' || (await freeSpace()) < SPACE_MIN) return 'importer.diskFull'
  if (e instanceof WriterStopped || PASSING.has(code)) return code
  return e instanceof ServerUnreachableError || e instanceof AuthRequiredError || (e instanceof EngineHttpError && e.status >= 500) ? 'importer.engineAway' : null
}

/** Notes a try that ended with `code`. The pause before the next one, or null when it had enough of them. */
export function pauseAfter(run: Journal, key: string, code: string, report: PhaseReport | null): number | null {
  const passed = report ? report.skipped.reduce((n, s) => n + (s.count ?? 1), report.done) : 0
  const before = run.tries[key] ?? { passed: -1, counts: {} }
  const counts = passed > before.passed ? {} : before.counts
  const count = (counts[code] ?? 0) + 1
  run.tries[key] = { passed: Math.max(passed, before.passed), counts: { ...counts, [code]: count } }
  return count < (MAX_TRIES_BY_CODE[code] ?? MAX_TRIES) ? PAUSES_MS[Math.min(count, PAUSES_MS.length) - 1] : null
}

/** `p`, or `importer.cancelled` as soon as the signal is aborted, also when it was before. */
export function unlessAborted<T>(signal: AbortSignal, p: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const end = () => reject(new LocalizedError('importer.cancelled'))
    if (signal.aborted) end()
    else signal.addEventListener('abort', end, { once: true })
    p.then(resolve, reject).finally(() => signal.removeEventListener('abort', end))
  })
}
