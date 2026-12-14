// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'
import { EngineHttpError } from './engine-api/http'
import { decodeError } from '../shared/i18n/errors'
import { createHome } from './home'
import { createAdmin } from './admin/admin'

vi.mock('./prefs', () => ({ currentOwnerName: () => 'Anna', currentLanguage: () => 'hu' }))

const e503 = (detail: string) => new EngineHttpError(503, JSON.stringify({ detail }))
const NOT_INIT = e503("Session store is not initialized. Start this profile's gateway to initialize it.")
const BUSY = e503('Session store is busy')
const CORRUPT = e503('Session database is corrupt')
const sleep = vi.fn(async () => {})
const code = (e: unknown) => decodeError(e)?.code

/** GET /api/sessions fails with `err` (every time, or the first `times` times); everything else answers empty. */
function http(err: Error, times = Infinity) {
  let n = 0
  return {
    get: vi.fn(async (path: string) => {
      if (path === '/api/sessions' && n++ < times) throw err
      if (path === '/api/sessions') return { sessions: [{ id: 's1', title: 'T', preview: null, last_active: 1, source: 'tui' }], total: 4 }
      return { messages: [] }
    }),
    getBinary: vi.fn(),
    send: vi.fn()
  }
}

describe('home recentSessions and the sessions-store 503', () => {
  it('not initialized: an empty list', async () => {
    expect(await createHome(http(NOT_INIT) as never, { storeRetrySleep: sleep }).recentSessions(5)).toEqual([])
  })
  it('not initialized, strict (move counters): fails with "engine starting", never a false 0', async () => {
    const err = await createHome(http(NOT_INIT) as never, { storeRetrySleep: sleep }).recentSessions(5, { strict: true }).catch((e) => e)
    expect(code(err)).toBe('sessions.engineStarting')
  })
  it('busy: retried 3 times, then "try again"', async () => {
    const h = http(BUSY)
    expect(code(await createHome(h as never, { storeRetrySleep: sleep }).recentSessions(5).catch((e) => e))).toBe('sessions.tryAgain')
    expect(h.get).toHaveBeenCalledTimes(3)
  })
  it('busy once: the data after the retry', async () => {
    expect(await createHome(http(BUSY, 1) as never, { storeRetrySleep: sleep }).recentSessions(5)).toHaveLength(1)
  })
  it('corrupt: the repair message', async () => {
    expect(code(await createHome(http(CORRUPT) as never, { storeRetrySleep: sleep }).recentSessions(5).catch((e) => e))).toBe('sessions.storeCorrupt')
  })
})

describe('admin session reads and the sessions-store 503', () => {
  it('recentArtifactsSource, not initialized: an empty list', async () => {
    expect(await createAdmin(http(NOT_INIT) as never, { storeRetrySleep: sleep }).recentArtifactsSource()).toEqual([])
  })
  it('recentArtifactsSource, busy: retried, then "try again"', async () => {
    const h = http(BUSY)
    expect(code(await createAdmin(h as never, { storeRetrySleep: sleep }).recentArtifactsSource().catch((e) => e))).toBe('sessions.tryAgain')
    expect(h.get).toHaveBeenCalledTimes(3)
  })
  it('recentArtifactsSource, corrupt: the repair message', async () => {
    expect(code(await createAdmin(http(CORRUPT) as never, { storeRetrySleep: sleep }).recentArtifactsSource().catch((e) => e))).toBe('sessions.storeCorrupt')
  })
  it('sessionCount, not initialized: unknown (an error), never a false 0', async () => {
    expect(code(await createAdmin(http(NOT_INIT) as never, { storeRetrySleep: sleep }).sessionCount('nim').catch((e) => e))).toBe('sessions.engineStarting')
  })
  it('sessionCount, busy once: the total after the retry', async () => {
    expect(await createAdmin(http(BUSY, 1) as never, { storeRetrySleep: sleep }).sessionCount('nim')).toBe(4)
  })
  it('sessionCount, corrupt: the repair message', async () => {
    expect(code(await createAdmin(http(CORRUPT) as never, { storeRetrySleep: sleep }).sessionCount('nim').catch((e) => e))).toBe('sessions.storeCorrupt')
  })
})
