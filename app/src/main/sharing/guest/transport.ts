// One HTTP request to a host. The host is not trusted: no redirect is followed, what it sends is measured and timed,
// and nothing of it gets into an error.
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { GUEST_STATUS, KEY_HEADER, makeInvite, parseInvite } from '../../../shared/sharing-protocol'
import { quarantine } from '../quarantine'
import type { Clock } from './clock'
import { guestError, hostError, type Failure } from './errors'

/** More than the longest page of a conversation. */
export const ANSWER_LIMIT = 16 << 20
const ERROR_LIMIT = 64 << 10
const DOWNLOAD_LIMIT = 4 * 1024 ** 3

/** Whether an address is a host's: what an invite may hold, and nothing else. */
export const isHostUrl = (url: string, dev: boolean): boolean => parseInvite(makeInvite(url, 'x'), dev)?.url === url

export interface RequestOptions {
  url: string
  method: string
  path: string
  token?: string
  /** The id of the key this machine has at the host's public door. */
  key?: string
  type?: string
  body?: string | Uint8Array
  /** Bytes of the answer. */
  limit: number
  /** For all of it. For a download: between two pieces. */
  timeoutMs: number
  /** For all of a download. */
  totalMs?: number
  clock: Clock
  dev: boolean
  signal?: AbortSignal
}

interface Taking<T> {
  /** It moves: the time starts again. */
  alive(): void
  done(v: T): void
  fail(f: Failure): void
}

/** Sends it, and lets `take` read the answer. Every error is a Failure. */
function send<T>(o: RequestOptions, take: (res: http.IncomingMessage, t: Taking<T>) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let req: http.ClientRequest | null = null
    let stopTimer = (): void => {}
    let stopTotal = (): void => {}
    let settled = false
    const settle = (): boolean => {
      if (settled) return false
      settled = true
      stopTimer()
      stopTotal()
      o.signal?.removeEventListener('abort', aborted)
      return true
    }
    const fail = (f: Failure): void => {
      if (!settle()) return
      req?.destroy()
      reject(guestError(f))
    }
    const aborted = (): void => fail('unreachable')
    const alive = (): void => {
      if (settled) return
      stopTimer()
      stopTimer = o.clock.after(o.timeoutMs, () => fail('unreachable'))
    }
    if (o.signal?.aborted || !isHostUrl(o.url, o.dev)) return fail('unreachable')
    const u = new URL(o.path, o.url)
    if (u.origin !== o.url) return fail('unreachable')
    o.signal?.addEventListener('abort', aborted)
    alive()
    if (o.totalMs) stopTotal = o.clock.after(o.totalMs, () => fail('unreachable'))
    try {
      const secure = u.protocol === 'https:'
      req = (secure ? https : http).request(u, {
        method: o.method,
        agent: false, // a kept connection may have died while the Mac slept
        ...(secure ? { rejectUnauthorized: true } : {}),
        headers: {
          ...(o.token ? { Authorization: `Bearer ${o.token}` } : {}),
          ...(o.key ? { [KEY_HEADER]: o.key } : {}),
          ...(o.body === undefined ? {} : { 'Content-Type': o.type ?? 'application/json', 'Content-Length': Buffer.byteLength(o.body) })
        }
      })
      req.on('error', () => fail('unreachable'))
      req.on('response', (res) => {
        res.on('error', () => fail('unreachable'))
        res.on('close', () => {
          if (!res.complete) fail('unreachable')
        })
        take(res, { alive, fail, done: (v) => void (settle() && resolve(v)) })
      })
      req.end(o.body)
    } catch {
      fail('unreachable')
    }
  })
}

interface Reply {
  status: number
  body: Buffer
}

function collect(res: http.IncomingMessage, limit: number, t: Taking<Reply>): void {
  const chunks: Buffer[] = []
  let size = 0
  res.on('data', (c: Buffer) => {
    size += c.length
    if (size <= limit) return void chunks.push(c)
    chunks.length = 0
    t.fail('badAnswer')
  })
  res.on('end', () => {
    if (res.complete) t.done({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) })
  })
}

/** The JSON of the answer; `{ok:false,error}` is thrown as that error. */
export async function request(o: RequestOptions): Promise<unknown> {
  return jsonOf(await send<Reply>(o, (res, t) => collect(res, o.limit, t)))
}

function jsonOf({ status, body }: Reply): unknown {
  if (status < 200 || (status >= 300 && status < 400)) throw guestError('badAnswer')
  let v: unknown
  try {
    v = JSON.parse(body.toString('utf8'))
  } catch {
    // Tailscale's own page: the app behind it is not running.
    throw guestError(status >= 500 ? 'unreachable' : 'badAnswer')
  }
  if (v && typeof v === 'object' && 'ok' in v && v.ok === false && 'error' in v && typeof v.error === 'string') {
    // Only a 401 ends anything.
    if (v.error === 'refused' && status !== GUEST_STATUS.refused) throw guestError('badAnswer')
    throw hostError(v.error)
  }
  if (status !== GUEST_STATUS.ok) throw guestError('badAnswer')
  return v
}

/** Saves the answer as `target`, which stays as it was until all of it is there. */
export async function download(o: Omit<RequestOptions, 'limit' | 'method' | 'body'>, target: string): Promise<void> {
  const part = `${target}.${randomBytes(4).toString('hex')}.part`
  const out = fs.createWriteStream(part, { flags: 'wx' })
  // At once: when the app quits there is no time for what comes below.
  const aborted = (): void => fs.rmSync(part, { force: true })
  o.signal?.addEventListener('abort', aborted)
  try {
    await once(out, 'open')
  } catch {
    o.signal?.removeEventListener('abort', aborted)
    throw guestError('cannotSave')
  }
  const closed = new Promise((r) => out.once('close', r))
  try {
    const error = await send<Reply | null>({ ...o, method: 'GET', limit: ERROR_LIMIT }, (res, t) => {
      if (res.statusCode !== GUEST_STATUS.ok) return collect(res, ERROR_LIMIT, t)
      if (res.headers['content-type'] !== 'application/octet-stream') return t.fail('badAnswer')
      let size = 0
      res.on('data', (c: Buffer) => {
        t.alive()
        if ((size += c.length) > DOWNLOAD_LIMIT) t.fail('badAnswer')
      })
      out.on('error', () => t.fail('cannotSave'))
      out.on('finish', () => t.done(null))
      res.pipe(out)
    })
    if (error) {
      jsonOf(error)
      throw guestError('badAnswer')
    }
    await closed
    try {
      await quarantine(part)
      await fs.promises.rename(part, target)
    } catch {
      throw guestError('cannotSave')
    }
  } catch (e) {
    out.on('error', () => {}).destroy()
    await closed
    await fs.promises.rm(part, { force: true }).catch(() => {})
    throw e
  } finally {
    o.signal?.removeEventListener('abort', aborted)
  }
}
