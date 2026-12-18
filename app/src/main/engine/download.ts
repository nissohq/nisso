import fs from 'node:fs'
import { once } from 'node:events'
import type { ReadableStream as NodeWebStream } from 'node:stream/web'
import { LocalizedError } from '../../shared/i18n/errors'

export interface DownloadOptions {
  url: string
  dest: string
  /** The exact expected size (from the lock). */
  size: number
  fetch: typeof fetch
  onProgress?: (received: number, total: number) => void
  signal?: AbortSignal
  /** Abort when no byte arrives for this long (default 60 s; also covers a server that never answers). */
  stallMs?: number
}

const STALL_MS = 60_000

class Oversize extends Error {}

const failed = () => new LocalizedError('engine.downloadFailed')

export interface RetryPolicy {
  /** Total tries, the first one included. */
  attempts: number
  /** Wait before try `n` (n = 1 for the first retry). */
  delayMs: (n: number) => number
}

/** For real installs: a connection the network refuses or drops is common (resumes from the `.part`). */
export const DOWNLOAD_RETRY: RetryPolicy = { attempts: 6, delayMs: (n) => Math.min(30_000, 2_000 * 2 ** (n - 1)) }

const isDownloadFailure = (e: unknown) => e instanceof LocalizedError && e.errorCode === 'engine.downloadFailed'

/** Runs `run` again after an `engine.downloadFailed`, up to `policy.attempts` tries; never after the caller's abort. */
export async function withDownloadRetry<T>(run: () => Promise<T>, policy: RetryPolicy | undefined, signal?: AbortSignal): Promise<T> {
  const attempts = Math.max(1, policy?.attempts ?? 1)
  for (let n = 1; ; n++) {
    try {
      return await run()
    } catch (e) {
      if (n >= attempts || signal?.aborted || !isDownloadFailure(e)) throw e
      await new Promise<void>((resolve) => {
        const t = setTimeout(done, policy!.delayMs(n))
        function done() {
          clearTimeout(t)
          signal?.removeEventListener('abort', done)
          resolve()
        }
        signal?.addEventListener('abort', done)
      })
      if (signal?.aborted) throw e
    }
  }
}

/** Download `url` to `dest` via `dest.part`, resuming a previous `.part` with a Range request.
 * A network error or a stall keeps the `.part` for a later resume (`engine.downloadFailed`); the caller's abort (a user
 * cancel) removes it; a body over `size` removes it (`engine.downloadSize`). */
export async function downloadResumable(o: DownloadOptions): Promise<void> {
  const part = `${o.dest}.part`
  let start = 0
  try {
    start = fs.statSync(part).size
  } catch {
    start = 0
  }
  if (start > o.size) {
    fs.rmSync(part, { force: true })
    start = 0
  }
  if (start === o.size && start > 0) {
    fs.renameSync(part, o.dest)
    o.onProgress?.(o.size, o.size)
    return
  }

  // One controller for the caller's abort and the stall timer; the timer restarts with every chunk.
  const ctl = new AbortController()
  const onAbort = () => ctl.abort()
  if (o.signal?.aborted) ctl.abort()
  o.signal?.addEventListener('abort', onAbort)
  let stallTimer: ReturnType<typeof setTimeout> | undefined
  let stalled: () => void = () => {}
  const stall = new Promise<never>((_, reject) => {
    stalled = () => reject(failed())
  })
  stall.catch(() => undefined)
  const arm = () => {
    clearTimeout(stallTimer)
    stallTimer = setTimeout(() => {
      ctl.abort()
      stalled()
    }, o.stallMs ?? STALL_MS)
    stallTimer.unref?.()
  }
  try {
    arm()
    await body()
  } catch (e) {
    // A cancel starts over next time: no partial file stays behind.
    if (o.signal?.aborted) fs.rmSync(part, { force: true })
    throw e
  } finally {
    clearTimeout(stallTimer)
    o.signal?.removeEventListener('abort', onAbort)
  }

  async function body(): Promise<void> {
    let res: Response
    for (let attempt = 0; ; attempt++) {
      try {
        res = await Promise.race([o.fetch(o.url, { headers: start > 0 ? { Range: `bytes=${start}-` } : {}, signal: ctl.signal }), stall])
      } catch {
        throw failed()
      }
      // 416: the .part no longer fits the remote file; drop it and restart from zero, once.
      if (res.status === 416 && start > 0 && attempt === 0) {
        fs.rmSync(part, { force: true })
        start = 0
        continue
      }
      break
    }
    if (!res.ok || !res.body) throw failed()
    let append = false
    if (res.status === 206 && start > 0) {
      // A 206 must continue exactly where the .part ends.
      const cr = res.headers.get('content-range')
      const m = cr ? /^bytes (\d+)-/.exec(cr) : null
      if (m && Number(m[1]) !== start) throw failed()
      append = true
    }
    let received = append ? start : 0

    const out = fs.createWriteStream(part, { flags: append ? 'a' : 'w' })
    // Handled from the start: an error that comes while the line is silent must not be an unhandled rejection.
    const closed = once(out, 'close').catch(() => undefined)
    let writeError: Error | null = null
    const broken = new Promise<never>((_, reject) => {
      out.on('error', (e) => {
        writeError ??= e
        reject(e)
      })
    })
    broken.catch(() => undefined)
    let error: unknown = null
    const reader = (res.body as unknown as NodeWebStream<Uint8Array>).getReader()
    try {
      for (;;) {
        const r = await Promise.race([reader.read(), stall, broken])
        if (r.done) break
        arm()
        if (ctl.signal.aborted) throw failed()
        const buf = r.value
        received += buf.length
        if (received > o.size) throw new Oversize()
        if (!out.write(buf)) await Promise.race([once(out, 'drain'), broken])
        o.onProgress?.(received, o.size)
      }
    } catch (e) {
      error = e
      void reader.cancel().catch(() => undefined)
    }
    out.end()
    await closed

    if (error instanceof Oversize) {
      fs.rmSync(part, { force: true })
      throw new LocalizedError('engine.downloadSize')
    }
    // The cause tells a caller that cares (a full disk) what the write failed with.
    if (writeError) throw Object.assign(failed(), { cause: writeError })
    if (error || received !== o.size) throw failed()
    fs.renameSync(part, o.dest)
  }
}
