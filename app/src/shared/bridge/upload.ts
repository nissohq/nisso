// Sends a file of a message in pieces (`/api/upload`), through breaks of the connection. Never more than one piece of it is
// in memory. A copy of this file is part of the iPhone app: how a file is read there comes from outside.
import { MAX_ATTACHED_BYTES } from '../chat'
import { LocalizedError, decodeError, encodeError } from '../i18n/errors'
import type { UploadOpts } from '../ipc'
import { MAX_UPLOAD, UPLOAD_PIECE } from '../mobile'

export interface UploadSource {
  name: string
  size: number
  /** Rejects when the file cannot be read (any more). */
  slice(from: number, to: number): Promise<Uint8Array | Blob>
}

export interface UploadAnswer {
  status: number
  body: { id?: unknown; at?: unknown; path?: unknown; error?: unknown } | null
}

/** The machine was not reached, or did not answer in time. */
export class NoAnswerError extends Error {}

export interface UploadCalls {
  /** Throws NoAnswerError; anything else that it throws ends the upload, as when this device was revoked. */
  call(method: 'POST' | 'GET' | 'PUT' | 'DELETE', path: string, body: unknown, o: { timeoutMs?: number; signal?: AbortSignal }): Promise<UploadAnswer>
  /** Still paired. */
  paired(): boolean
  /** What a status without a text says. */
  statusText(status: number): string
}

type Staged = { path: string; size: number }

const WAITS_MS = [1000, 2000, 5000, 10_000, 15_000]
/** So long without getting any further. */
const GIVE_UP_MS = 30 * 60_000
/** A machine that keeps forgetting what it was sent. */
const MAX_BEGINS = 6
/** What came of a piece by then is kept there. */
const PIECE_MS = 120_000
const CALL_MS = 20_000
const READ_MS = 30_000
/** Telling it that a file is not wanted: so many times, then it finds out by itself. */
const DROP_TRIES = 10

const waitOf = (n: number): number => WAITS_MS[Math.min(n, WAITS_MS.length - 1)]

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done)
  })
}

const stopped = (): Error => new Error('The upload was stopped')

/** Rejects once it is stopped. */
function whenStopped(signal: AbortSignal): Promise<never> {
  const p = new Promise<never>((_, reject) => {
    if (signal.aborted) reject(stopped())
    else signal.addEventListener('abort', () => reject(stopped()))
  })
  p.catch(() => undefined)
  return p
}

/** The machine is not there now, or has no time. 500 is not: there something is wrong that waiting does not cure. */
function isPause(a: UploadAnswer): boolean {
  if (a.status === 429) return decodeError(a.body?.error)?.code === 'mobile.tooManyRequests'
  return [408, 502, 503, 504].includes(a.status)
}

async function read(src: UploadSource, from: number, to: number, stop: Promise<never>): Promise<Uint8Array | Blob> {
  if (from === to) return new Uint8Array(0)
  for (let again = false; ; again = true) {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<null>((r) => (timer = setTimeout(() => r(null), READ_MS)))
    const data = await Promise.race([src.slice(from, to).catch(() => null), late, stop]).finally(() => clearTimeout(timer))
    if (data) {
      if ((data instanceof Uint8Array ? data.byteLength : data.size) !== to - from) throw new LocalizedError('chat.fileChanged')
      return data
    }
    // Once more: a page that iOS had stopped wakes up with its time run out.
    if (again) throw new LocalizedError('chat.fileUnreadable')
  }
}

/** `whole`: how a machine takes a file that does not know `/api/upload`. */
export function createUploader(c: UploadCalls): {
  send(src: UploadSource, o: UploadOpts, whole: (bytes: Uint8Array) => Promise<Staged>): Promise<Staged>
  /** Takes back a file that was sent; any other path is nothing. */
  forget(path: string): Promise<void>
} {
  const ids = new Map<string, string>()
  let tail: Promise<unknown> = Promise.resolve()

  async function drop(id: string): Promise<void> {
    for (let n = 0; n < DROP_TRIES && c.paired(); n++) {
      try {
        if (!isPause(await c.call('DELETE', `/api/upload/${id}`, undefined, { timeoutMs: CALL_MS }))) return
      } catch (e) {
        if (!(e instanceof NoAnswerError)) return
      }
      await sleep(waitOf(n))
    }
  }

  async function sendOne(src: UploadSource, o: UploadOpts, whole: (bytes: Uint8Array) => Promise<Staged>, signal: AbortSignal): Promise<Staged> {
    const stop = whenStopped(signal)
    /** Since it got further: how long it waited, and how often. */
    let waited = 0
    let waits = 0
    const pause = async (): Promise<void> => {
      if (waited >= GIVE_UP_MS) throw new Error(encodeError('mobile.macOffline'))
      const ms = waitOf(waits++)
      waited += ms
      await sleep(ms, signal)
      if (signal.aborted) throw stopped()
    }
    /** Null: a break. */
    const ask = async (method: 'POST' | 'GET' | 'PUT', path: string, body?: unknown): Promise<UploadAnswer | null> => {
      const timeoutMs = method === 'PUT' ? PIECE_MS : CALL_MS
      const from = Date.now()
      try {
        // Not the POST: stopped before its answer, nobody would know what to delete.
        const a = await c.call(method, path, body, { timeoutMs, ...(method === 'POST' ? {} : { signal }) })
        // Without its text a yes is one that broke off.
        if (!isPause(a) && !(a.status === 200 && !a.body)) return a
      } catch (e) {
        if (method !== 'POST' && signal.aborted) throw stopped()
        if (!(e instanceof NoAnswerError)) throw e
      }
      // No longer than that: a page that was asleep did not try for hours.
      waited += Math.min(Math.max(0, Date.now() - from), timeoutMs)
      return null
    }
    const patiently = async (method: 'POST' | 'GET', path: string, body?: unknown): Promise<UploadAnswer> => {
      for (;;) {
        const a = await ask(method, path, body)
        if (a) return a
        await pause()
      }
    }
    const refused = (a: UploadAnswer): Error => new Error(typeof a.body?.error === 'string' && a.body.error ? a.body.error : c.statusText(a.status))
    const say = (at: number): void => {
      if (src.size > UPLOAD_PIECE && !signal.aborted) o.onProgress(at / src.size)
    }

    /** Null: the machine does not know it any more. */
    async function pieces(id: string): Promise<string | null> {
      let at = 0
      say(0)
      const take = (a: UploadAnswer): string | null => {
        const now = Number(a.body?.at)
        if (!(now >= 0 && now <= src.size)) throw refused(a)
        if (now > at) waited = waits = 0
        at = now
        say(at)
        return typeof a.body?.path === 'string' ? a.body.path : null
      }
      for (;;) {
        const before = at
        const a = await ask('PUT', `/api/upload/${id}?at=${at}`, await read(src, at, Math.min(at + UPLOAD_PIECE, src.size), stop))
        if (a?.status === 404) return null
        if (a?.status === 200) {
          const path = take(a)
          if (path) return path
          if (at > before) continue
        } else if (a && a.status !== 409) throw refused(a)
        // A break, or (409) another piece is still being written there.
        await pause()
        const b = await patiently('GET', `/api/upload/${id}`)
        if (b.status === 404) return null
        if (b.status !== 200) throw refused(b)
        const path = take(b)
        if (path) return path
      }
    }

    if (signal.aborted) throw stopped()
    if (src.size > MAX_UPLOAD) throw new LocalizedError('chat.fileOver', { gb: MAX_UPLOAD / 1024 ** 3 })
    let id: string | null = null
    try {
      for (let begins = 0; begins < MAX_BEGINS; begins++) {
        if (begins) await pause()
        const a = await patiently('POST', '/api/upload', { name: src.name, size: src.size })
        if (a.status === 404 || a.status === 405) {
          if (src.size > MAX_ATTACHED_BYTES) throw new LocalizedError('chat.tooLargeFile', { mb: MAX_ATTACHED_BYTES / 1024 / 1024 })
          const data = await read(src, 0, src.size, stop)
          return await whole(data instanceof Uint8Array ? data : new Uint8Array(await data.arrayBuffer()))
        }
        if (a.status !== 200 || typeof a.body?.id !== 'string') throw refused(a)
        id = a.body.id
        if (signal.aborted) throw stopped()
        const path = await pieces(id)
        if (path) {
          if (signal.aborted) throw stopped()
          ids.set(path, id)
          return { path, size: src.size }
        }
        id = null
      }
      throw new Error(encodeError('mobile.macOffline'))
    } catch (e) {
      if (id) void drop(id)
      throw e
    }
  }

  return {
    send(src, o, whole) {
      const stop = new AbortController()
      o.onStop(() => stop.abort())
      const run = tail.then(() => sendOne(src, o, whole, stop.signal))
      tail = run.catch(() => undefined)
      return Promise.race([run, whenStopped(stop.signal)])
    },
    async forget(path) {
      const id = ids.get(path)
      if (!ids.delete(path)) return
      await drop(id!)
    }
  }
}
