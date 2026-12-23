import crypto from 'node:crypto'
import http from 'node:http'

/**
 * The live data of a published app on the machine where its service does not run. The page's request goes over the
 * two machines' own connection, and the machine that has the service asks it there. The Mac asks the VPS directly; the
 * VPS cannot reach the Mac, so its requests wait in a queue that the Mac keeps asking for (a long poll).
 */
export interface LiveAsk {
  slug: string
  /** Which version it is: its number may differ on the two machines for a moment, its creation time does not. */
  createdAt: number
  method: 'GET' | 'POST'
  /** Path and query at the service. */
  path: string
  accept?: string
  type?: string
  /** base64 */
  body?: string
}
export interface LiveAnswer {
  status: number
  type: string
  /** base64 */
  body: string
}
/** Asks the other machine; null: it cannot be reached, or the service there does not answer. */
export type LiveSource = (ask: LiveAsk) => Promise<LiveAnswer | null>

export const LIVE_BODY_MAX = 1024 * 1024
export const LIVE_ANSWER_MAX = 20 * 1024 * 1024
/** A refresh may collect for a while; a service that says nothing for this long is taken for dead. */
export const LIVE_TIMEOUT_MS = 120_000
/** How long the VPS holds the Mac's question for work. */
export const LIVE_HOLD_MS = 25_000
/** The Mac asks again at once; one that has not for this long is away. */
const GONE_MS = 10_000
const MAX_WAITING = 50
/** How many requests of one machine's pages run here at a time. */
const MAX_RUNNING = 8

const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max
/** One header value or path: no line break or other control character gets through. */
const line = (v: unknown, max: number): v is string => text(v, max) && /^[\x20-\x7e]*$/.test(v)

export function readLiveAsk(v: unknown): LiveAsk | null {
  const a = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>
  if (!text(a.slug, 64) || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(a.slug) || typeof a.createdAt !== 'number') return null
  if (a.method !== 'GET' && a.method !== 'POST') return null
  if (!line(a.path, 8192) || !a.path.startsWith('/') || a.path.includes(' ')) return null
  if ((a.accept !== undefined && !line(a.accept, 1000)) || (a.type !== undefined && !line(a.type, 200))) return null
  if (a.body !== undefined && !text(a.body, Math.ceil(LIVE_BODY_MAX / 3) * 4)) return null
  return { slug: a.slug, createdAt: a.createdAt, method: a.method, path: a.path, ...(a.accept ? { accept: a.accept as string } : {}), ...(a.type ? { type: a.type as string } : {}), ...(a.body ? { body: a.body as string } : {}) }
}

export function readLiveAnswer(v: unknown): LiveAnswer | null {
  const a = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>
  if (typeof a.status !== 'number' || !Number.isInteger(a.status) || a.status < 200 || a.status > 599) return null
  return line(a.type, 200) && text(a.body, Math.ceil(LIVE_ANSWER_MAX / 3) * 4) ? { status: a.status, type: a.type, body: a.body } : null
}

/** Asks the service on this machine; nothing of the asker goes there but what the request is made of. */
export function askService(port: number, a: LiveAsk, timeoutMs = LIVE_TIMEOUT_MS): Promise<LiveAnswer | null> {
  return new Promise((resolve) => {
    const body = a.body ? Buffer.from(a.body, 'base64') : null
    const headers: http.OutgoingHttpHeaders = { host: `127.0.0.1:${port}`, ...(a.accept ? { accept: a.accept } : {}), ...(a.type ? { 'content-type': a.type } : {}), ...(a.method === 'POST' ? { 'content-length': body?.length ?? 0 } : {}) }
    let req: http.ClientRequest
    const end = (r: LiveAnswer | null): void => {
      clearTimeout(timer)
      resolve(r)
      if (!r) req?.destroy()
    }
    // The whole answer, not only its silences: one that never ends would hold the page for ever.
    const timer = setTimeout(() => end(null), timeoutMs)
    try {
      req = http.request({ host: '127.0.0.1', port, path: a.path, method: a.method, headers }, (res) => {
        const chunks: Buffer[] = []
        let size = 0
        res.on('data', (c: Buffer) => {
          if ((size += c.length) > LIVE_ANSWER_MAX) return end(null)
          chunks.push(c)
        })
        res.on('error', () => end(null)).on('aborted', () => end(null))
        res.on('end', () => {
          const type = res.headers['content-type'] ?? ''
          end({ status: Math.max(200, res.statusCode ?? 502), type: line(type, 200) && type ? type : 'application/octet-stream', body: Buffer.concat(chunks).toString('base64') })
        })
      })
      req.on('error', () => end(null))
      req.end(body ?? undefined)
    } catch {
      end(null)
    }
  })
}

export interface LiveQueue {
  /** The VPS's page asks; answered when the Mac has brought the answer. */
  ask: LiveSource
  /** The Mac asks for work: a request, or null after `holdMs`. `gone` = its connection closed. */
  next(holdMs?: number, gone?: AbortSignal): Promise<{ id: string; ask: LiveAsk } | null>
  answer(id: string, a: LiveAnswer | null): void
  stop(): void
}

export function liveQueue(o: { now?: () => number; timeoutMs?: number; goneMs?: number } = {}): LiveQueue {
  const now = o.now ?? Date.now
  const open = new Map<string, (a: LiveAnswer | null) => void>()
  let waiting: { id: string; ask: LiveAsk }[] = []
  let pollers: ((w: { id: string; ask: LiveAsk } | null) => void)[] = []
  let seen = -Infinity
  return {
    ask(ask) {
      if (!pollers.length && now() - seen > (o.goneMs ?? GONE_MS)) return Promise.resolve(null)
      if (open.size >= MAX_WAITING) return Promise.resolve(null)
      const id = crypto.randomUUID()
      return new Promise((resolve) => {
        const done = (a: LiveAnswer | null): void => {
          clearTimeout(timer)
          open.delete(id)
          waiting = waiting.filter((w) => w.id !== id)
          resolve(a)
        }
        const timer = setTimeout(() => done(null), o.timeoutMs ?? LIVE_TIMEOUT_MS + 15_000)
        timer.unref?.()
        open.set(id, done)
        const p = pollers.shift()
        if (p) p({ id, ask })
        else waiting.push({ id, ask })
      })
    },
    next(holdMs = LIVE_HOLD_MS, gone) {
      seen = now()
      const w = waiting.shift()
      if (w) return Promise.resolve(w)
      return new Promise((resolve) => {
        const end = (x: { id: string; ask: LiveAsk } | null): void => {
          clearTimeout(timer)
          gone?.removeEventListener('abort', left)
          pollers = pollers.filter((p) => p !== end)
          seen = now()
          resolve(x)
        }
        const left = (): void => {
          end(null)
          // A connection that broke is no sign of a Mac that is there.
          if (!pollers.length) seen = -Infinity
        }
        const timer = setTimeout(() => end(null), holdMs)
        timer.unref?.()
        gone?.addEventListener('abort', left)
        pollers.push(end)
      })
    },
    answer: (id, a) => open.get(id)?.(a),
    stop() {
      for (const p of [...pollers]) p(null)
      for (const d of [...open.values()]) d(null)
    }
  }
}

/** The hub's side as the Mac sees it. */
export interface LiveHub {
  ask: LiveSource
  /** `old`: a VPS that does not know this. */
  next(): Promise<{ id: string; ask: LiveAsk } | null | 'old'>
  answer(id: string, a: LiveAnswer | null): Promise<void>
}

/** The Mac's loop: takes the requests of the VPS's pages one after the other, and answers each when its service did. */
export function liveWorker(o: { hub: LiveHub; serve: LiveSource; retryMs?: number; oldMs?: number }): { start(): void; stop(): void } {
  let stopped = true
  let wake: (() => void) | null = null
  let running = 0
  const pause = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      const t = setTimeout(resolve, ms)
      t.unref?.()
      wake = () => (clearTimeout(t), resolve())
    })
  async function one(w: { id: string; ask: LiveAsk }): Promise<void> {
    running++
    try {
      const a = await o.serve(w.ask).catch(() => null)
      await o.hub.answer(w.id, a).catch(() => undefined)
    } finally {
      if (running-- === MAX_RUNNING) wake?.()
    }
  }
  async function run(): Promise<void> {
    while (!stopped) {
      if (running >= MAX_RUNNING) {
        await pause(1000)
        continue
      }
      try {
        const w = await o.hub.next()
        if (stopped) return
        if (w === 'old') await pause(o.oldMs ?? 5 * 60_000)
        else if (w) void one(w)
      } catch {
        // Asleep, offline or on another version: asked again a little later.
        if (!stopped) await pause(o.retryMs ?? 10_000)
      }
    }
  }
  return {
    start() {
      if (!stopped) return
      stopped = false
      void run()
    },
    stop() {
      stopped = true
      wake?.()
    }
  }
}
