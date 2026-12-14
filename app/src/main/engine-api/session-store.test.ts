// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'
import { EngineHttpError } from './http'
import { LIST_RETRY_DELAYS_MS, OPEN_RETRY_DELAYS_MS, readSessionList, retryStoreOpen, sessionStore503 } from './session-store'
import { LocalizedError, decodeError } from '../../shared/i18n/errors'

const e503 = (detail: unknown) => new EngineHttpError(503, JSON.stringify({ detail }))
const NOT_INIT = e503("Session store is not initialized. Start this profile's gateway to initialize it.")
const BUSY = e503('Session store is busy, try again')
const CORRUPT = e503('Session database is corrupt: database disk image is malformed')
const noSleep = vi.fn(async () => {})

describe('sessionStore503', () => {
  it('classifies the documented not-initialized body', () => {
    expect(sessionStore503(NOT_INIT)).toBe('not-initialized')
  })
  it('classifies corrupt and malformed details', () => {
    expect(sessionStore503(CORRUPT)).toBe('corrupt')
    expect(sessionStore503(e503('database disk image is malformed'))).toBe('corrupt')
  })
  it('treats any other 503 (busy, replaced store, no body) as busy', () => {
    expect(sessionStore503(BUSY)).toBe('busy')
    expect(sessionStore503(e503('Session store was replaced'))).toBe('busy')
    expect(sessionStore503(new EngineHttpError(503, ''))).toBe('busy')
    expect(sessionStore503(new EngineHttpError(503, 'not json'))).toBe('busy')
  })
  it('ignores non-503 errors', () => {
    expect(sessionStore503(new EngineHttpError(500, JSON.stringify({ detail: 'not initialized' })))).toBeNull()
    expect(sessionStore503(new Error('x'))).toBeNull()
    expect(sessionStore503(null)).toBeNull()
  })
})

describe('readSessionList', () => {
  it('passes a good read through as ready', async () => {
    expect(await readSessionList(async () => [1], [], { sleep: noSleep })).toEqual({ value: [1], state: 'ready' })
  })
  it('not-initialized: the empty value and the starting state, no retry', async () => {
    const fn = vi.fn().mockRejectedValue(NOT_INIT)
    expect(await readSessionList(fn, [] as number[], { sleep: noSleep })).toEqual({ value: [], state: 'starting' })
    expect(fn).toHaveBeenCalledTimes(1)
  })
  it('busy: retries (3 tries over about 2 s), then the soft busy state', async () => {
    const sleep = vi.fn(async () => {})
    const fn = vi.fn().mockRejectedValue(BUSY)
    expect(await readSessionList(fn, [] as number[], { sleep })).toEqual({ value: [], state: 'busy' })
    expect(fn).toHaveBeenCalledTimes(3)
    const total = LIST_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0)
    expect(total).toBeGreaterThanOrEqual(1500)
    expect(total).toBeLessThanOrEqual(2500)
    expect(sleep.mock.calls.map((c) => (c as unknown[])[0])).toEqual(LIST_RETRY_DELAYS_MS)
  })
  it('busy that clears on a retry returns the data', async () => {
    const fn = vi.fn().mockRejectedValueOnce(BUSY).mockResolvedValueOnce([7])
    expect(await readSessionList(fn, [] as number[], { sleep: noSleep })).toEqual({ value: [7], state: 'ready' })
  })
  it('corrupt: a LocalizedError that points to repair', async () => {
    const err = await readSessionList(() => Promise.reject(CORRUPT), [], { sleep: noSleep }).catch((e) => e)
    expect(err).toBeInstanceOf(LocalizedError)
    expect(decodeError(err)?.code).toBe('sessions.storeCorrupt')
  })
  it('other errors are rethrown as they are', async () => {
    const other = new EngineHttpError(500, '')
    await expect(readSessionList(() => Promise.reject(other), [], { sleep: noSleep })).rejects.toBe(other)
  })
})

describe('retryStoreOpen', () => {
  it('retries not-initialized and busy for about 10 s, then "the engine is still starting"', async () => {
    const sleep = vi.fn(async () => {})
    const fn = vi.fn().mockRejectedValueOnce(NOT_INIT).mockRejectedValue(BUSY)
    const err = await retryStoreOpen(fn, { sleep }).catch((e) => e)
    expect(decodeError(err)?.code).toBe('chat.engineStarting')
    expect(fn).toHaveBeenCalledTimes(OPEN_RETRY_DELAYS_MS.length + 1)
    const total = OPEN_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0)
    expect(total).toBeGreaterThanOrEqual(9000)
    expect(total).toBeLessThanOrEqual(11000)
  })
  it('returns once the store is up', async () => {
    const fn = vi.fn().mockRejectedValueOnce(NOT_INIT).mockRejectedValueOnce(BUSY).mockResolvedValue('ok')
    expect(await retryStoreOpen(fn, { sleep: noSleep })).toBe('ok')
    expect(fn).toHaveBeenCalledTimes(3)
  })
  it('corrupt fails at once with the repair message', async () => {
    const fn = vi.fn().mockRejectedValue(CORRUPT)
    const err = await retryStoreOpen(fn, { sleep: noSleep }).catch((e) => e)
    expect(decodeError(err)?.code).toBe('sessions.storeCorrupt')
    expect(fn).toHaveBeenCalledTimes(1)
  })
  it('non-503 errors are not retried', async () => {
    const other = new EngineHttpError(404, '')
    const fn = vi.fn().mockRejectedValue(other)
    await expect(retryStoreOpen(fn, { sleep: noSleep })).rejects.toBe(other)
    expect(fn).toHaveBeenCalledTimes(1)
  })
})
