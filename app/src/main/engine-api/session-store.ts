import { EngineHttpError } from './http'
import { LocalizedError } from '../../shared/i18n/errors'

/**
 * The 503s of the engine sessions router (hermes_cli/web_routers/sessions.py):
 * - `not-initialized`: the profile's session store does not exist until its gateway has started once
 *   (built-in engine on first start, trial mode without a gateway, during a restore);
 * - `corrupt`: the store's database is damaged ("corrupt" / "malformed");
 * - `busy`: any other 503 (a busy or transient store, a store that was just replaced).
 */
export type SessionStore503 = 'not-initialized' | 'busy' | 'corrupt'

/** What a session list read found: the data, the engine still starting (empty), or a busy store (empty, try again). */
export type SessionListState = 'ready' | 'starting' | 'busy'

function detailOf(body: string): string {
  try {
    const d = (JSON.parse(body) as { detail?: unknown })?.detail
    return typeof d === 'string' ? d : d === undefined ? '' : JSON.stringify(d)
  } catch {
    return body
  }
}

/** The kind of an engine sessions-store 503; null for anything else. */
export function sessionStore503(e: unknown): SessionStore503 | null {
  if (!(e instanceof EngineHttpError) || e.status !== 503) return null
  const d = detailOf(e.body ?? '').toLowerCase()
  if (d.includes('not initialized')) return 'not-initialized'
  if (d.includes('corrupt') || d.includes('malformed')) return 'corrupt'
  return 'busy'
}

/** Sessions list reads: 3 tries over about 2 s. */
export const LIST_RETRY_DELAYS_MS = [600, 1400]
/** Transcript/open reads: retried for about 10 s. */
export const OPEN_RETRY_DELAYS_MS = [500, 1000, 1500, 2000, 2500, 2500]

export interface RetryOptions {
  sleep?: (ms: number) => Promise<void>
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

const corruptError = () => new LocalizedError('sessions.storeCorrupt')

async function retry503<T>(fn: () => Promise<T>, kinds: readonly SessionStore503[], delays: readonly number[], sleep: (ms: number) => Promise<void>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn()
    } catch (e) {
      const k = sessionStore503(e)
      if (!k || !kinds.includes(k) || i >= delays.length) throw e
      await sleep(delays[i])
    }
  }
}

/**
 * A session list read (sidebar, recent sessions, admin lists). `not-initialized` gives `empty` with
 * state 'starting'; `busy` is retried, then gives `empty` with state 'busy'; `corrupt` throws a
 * LocalizedError that points to repair. Any other error is rethrown unchanged.
 */
export async function readSessionList<T>(fn: () => Promise<T>, empty: T, opts: RetryOptions = {}): Promise<{ value: T; state: SessionListState }> {
  try {
    return { value: await retry503(fn, ['busy'], LIST_RETRY_DELAYS_MS, opts.sleep ?? realSleep), state: 'ready' }
  } catch (e) {
    const k = sessionStore503(e)
    if (k === 'not-initialized') return { value: empty, state: 'starting' }
    if (k === 'busy') return { value: empty, state: 'busy' }
    if (k === 'corrupt') throw corruptError()
    throw e
  }
}

/** The error a list read throws where the caller cannot show a soft state (a count, a strict read). */
export function sessionListError(state: Exclude<SessionListState, 'ready'>): LocalizedError {
  return new LocalizedError(state === 'starting' ? 'sessions.engineStarting' : 'sessions.tryAgain')
}

/**
 * A transcript/open read: `not-initialized` and `busy` are retried for about 10 s, then fail with
 * "the engine is still starting" (never an empty transcript); `corrupt` fails at once.
 */
export async function retryStoreOpen<T>(fn: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  try {
    return await retry503(fn, ['not-initialized', 'busy'], OPEN_RETRY_DELAYS_MS, opts.sleep ?? realSleep)
  } catch (e) {
    const k = sessionStore503(e)
    if (k === 'corrupt') throw corruptError()
    if (k) throw new LocalizedError('chat.engineStarting')
    throw e
  }
}
