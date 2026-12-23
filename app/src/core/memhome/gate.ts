import { randomUUID } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { isHome, type MemoryHome } from './state'
import type { Outbox } from './outbox'

/** Set on what one gate sends to the other: a gate that is not the home refuses it instead of sending it back. */
export const HOP_HEADER = 'x-nisso-memory-hop'
export const GATE_STATUS_PATH = '/nisso/memory'
const MAX_BODY = 256 * 1024 * 1024
const DRAIN_EVERY_MS = 3_000
const SEND_TIMEOUT_MS = 60_000
/** Recall and reflect may run the model; they are never cut shorter than the bots' own limits. */
const READ_TIMEOUT_MS = 300_000

const BANK = '/v1/default/banks/[^/]+'
const RETAIN = new RegExp(`^${BANK}/memories$`)
const OPERATION = new RegExp(`^${BANK}/operations/([0-9a-f-]{36})$`)
const OPERATIONS = new RegExp(`^${BANK}/operations(/|$)`)
/** Reads, but makes a bank that is not there yet: on the copy such a row would stop the replication for good. */
const REFLECT = new RegExp(`^${BANK}/reflect$`)
/** POSTs that only read. Everything else that is not a GET changes the memory. */
const READING_POST = new RegExp(`^${BANK}/(memories/recall|memories/dry-run-extract|reflect|health/llm|document-transfer/export|mental-models/[^/]+/dry-run-refresh)$`)

/** Where a request belongs: `retain` and `write` to the home; `operation` also (the copy runs none); `read` stays here. */
export function kindOf(method: string, path: string): 'read' | 'operation' | 'retain' | 'write' {
  const m = method.toUpperCase()
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return OPERATIONS.test(path) ? 'operation' : 'read'
  if (m === 'POST' && RETAIN.test(path)) return 'retain'
  if (m === 'POST' && READING_POST.test(path)) return 'read'
  return 'write'
}

export interface GateOptions {
  port: number
  state: () => MemoryHome
  /** This machine's own Hindsight (its inner port). */
  local: () => string
  /** The other machine's gate, through the tunnel. */
  peer: () => string
  outbox: Outbox
  /** More for the status answer (the replication, the children). */
  details?: () => Record<string, unknown>
  drainEveryMs?: number
}

export interface Gate {
  port: number
  waiting(): number
  /** Tries to deliver what waits now; resolves when nothing more can go. */
  drain(): Promise<void>
  close(): Promise<void>
}

interface Answer {
  status: number
  type: string
  body: Buffer
}

const json = (status: number, v: unknown): Answer => ({ status, type: 'application/json', body: Buffer.from(JSON.stringify(v)) })

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((done, fail) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > MAX_BODY) {
        fail(new Error('too large'))
        req.destroy()
      } else chunks.push(c)
    })
    req.on('end', () => done(Buffer.concat(chunks)))
    req.on('error', fail)
  })
}

async function send(base: string, method: string, url: string, body: Buffer | null, o: { type?: string; hop: boolean; timeoutMs: number }): Promise<Answer> {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: { ...(body && body.length ? { 'content-type': o.type ?? 'application/json' } : {}), accept: 'application/json', ...(o.hop ? { [HOP_HEADER]: '1' } : {}) },
    ...(body && body.length ? { body: new Uint8Array(body) } : {}),
    redirect: 'manual',
    signal: AbortSignal.timeout(o.timeoutMs)
  })
  return { status: res.status, type: res.headers.get('content-type') ?? 'application/json', body: Buffer.from(await res.arrayBuffer()) }
}

/** The home cannot take it now (down, starting, or switching): a retain waits, nothing is lost. */
const notNow = (status: number): boolean => status === 421 || status === 429 || status >= 500

/**
 * The address the bots know, once the memory is on two machines. Reads go to this machine's own Hindsight; writes go to
 * the memory's home. A retain that the home cannot take now waits in the outbox and is answered as accepted.
 */
export async function startGate(o: GateOptions): Promise<Gate> {
  let draining: Promise<void> | null = null
  let closed = false

  const accepted = (path: string, id: string, items: number): Answer =>
    json(200, { success: true, bank_id: decodeURIComponent(path.split('/')[4] ?? ''), items_count: items, async: true, operation_id: id, operation_ids: [id] })

  /** To the memory's home: this machine's Hindsight, or the other machine's gate. */
  const toHome = (method: string, url: string, body: Buffer | null, type?: string, timeoutMs = SEND_TIMEOUT_MS): Promise<Answer> => {
    const here = isHome(o.state())
    return send(here ? o.local() : o.peer(), method, url, body, { type, hop: !here, timeoutMs })
  }

  const drainNow = async (): Promise<void> => {
    while (!closed && !o.state().hold) {
      const w = o.outbox.first()
      if (!w) return
      let a: Answer
      try {
        a = await toHome('POST', w.path, Buffer.from(JSON.stringify(w.body)))
      } catch {
        return
      }
      if (a.status < 300) w.done()
      else if (notNow(a.status)) return
      else {
        // The home understood it and will never take it: set aside, or it would hold up everything behind it.
        console.error(`Memory outbox: the home refused a write (${a.status})`)
        w.refuse()
      }
    }
  }
  const drain = (): Promise<void> => (draining ??= drainNow().finally(() => (draining = null)))

  const retain = async (path: string, url: string, raw: Buffer, hop: boolean): Promise<Answer> => {
    let body: Record<string, unknown>
    try {
      body = JSON.parse(raw.toString('utf8')) as Record<string, unknown>
      if (!Array.isArray(body.items)) throw new Error('no items')
    } catch {
      return json(422, { detail: 'not a retain request' })
    }
    // From the other gate: it keeps its own outbox, so it hears plainly when this is not the home or not now.
    if (hop) return o.state().hold ? json(503, { detail: 'memory is switching' }) : send(o.local(), 'POST', url, raw, { hop: false, timeoutMs: SEND_TIMEOUT_MS })
    const id = typeof body.operation_id === 'string' ? body.operation_id : randomUUID()
    const wait = (): Answer => {
      o.outbox.add({ id, path: url, body: { ...body, async: true, operation_id: id } })
      return accepted(path, id, (body.items as unknown[]).length)
    }
    // What already waits goes first: a session's turns are appended in order.
    if (o.state().hold || o.outbox.size() > 0) {
      const a = wait()
      void drain()
      return a
    }
    // A synchronous one on the home itself keeps its meaning; every other one is made repeatable by its id.
    const sync = body.async !== true
    if (sync && isHome(o.state())) return send(o.local(), 'POST', url, raw, { hop: false, timeoutMs: READ_TIMEOUT_MS })
    try {
      const a = await toHome('POST', url, Buffer.from(JSON.stringify({ ...body, async: true, operation_id: id })))
      return notNow(a.status) ? wait() : a
    } catch {
      return wait()
    }
  }

  /** On the copy: the home answers; without it this machine does, but only for a bank it has. */
  const reflectOnCopy = async (path: string, url: string, raw: Buffer, type?: string): Promise<Answer> => {
    try {
      const a = await send(o.peer(), 'POST', url, raw, { type, hop: true, timeoutMs: READ_TIMEOUT_MS })
      if (!notNow(a.status)) return a
    } catch {
      /* away: from here, below */
    }
    const list = await send(o.local(), 'GET', '/v1/default/banks', null, { hop: false, timeoutMs: SEND_TIMEOUT_MS })
    const banks = (JSON.parse(list.body.toString('utf8')) as { banks?: { bank_id?: unknown }[] }).banks ?? []
    if (!banks.some((b) => b.bank_id === decodeURIComponent(path.split('/')[4] ?? ''))) return json(503, { detail: 'nothing is known here yet' })
    return send(o.local(), 'POST', url, raw, { type, hop: false, timeoutMs: READ_TIMEOUT_MS })
  }

  const answer = async (req: http.IncomingMessage): Promise<Answer> => {
    const url = req.url ?? '/'
    const path = url.split('?')[0]
    const method = req.method ?? 'GET'
    if (path === GATE_STATUS_PATH) return json(200, { ...o.state(), waiting: o.outbox.size(), ...o.details?.() })
    const raw = await readBody(req)
    const type = req.headers['content-type']
    const hop = req.headers[HOP_HEADER] !== undefined
    const st = o.state()
    const kind = kindOf(method, path)
    if (hop && !isHome(st)) return json(421, { detail: 'the memory does not live here' })
    switch (kind) {
      case 'read': {
        // Until the first copy is complete the home answers; without it, what is here.
        if (st.copying && !isHome(st)) return send(o.peer(), method, url, raw, { type, hop: true, timeoutMs: READ_TIMEOUT_MS })
        if (!isHome(st) && REFLECT.test(path)) return reflectOnCopy(path, url, raw, type)
        return send(o.local(), method, url, raw, { type, hop: false, timeoutMs: READ_TIMEOUT_MS })
      }
      case 'operation': {
        const id = OPERATION.exec(path)?.[1]
        // Safe on disk here and delivered later: nobody has to wait for it.
        if (id && o.outbox.has(id)) return json(200, { operation_id: id, status: 'completed' })
        return toHome(method, url, raw, type)
      }
      case 'retain':
        return retain(path, url, raw, hop)
      case 'write':
        if (st.hold) return json(503, { detail: 'memory is switching' })
        return toHome(method, url, raw, type, READ_TIMEOUT_MS)
    }
  }

  const server = http.createServer((req, res) => {
    answer(req)
      .catch((e) => json(502, { detail: `memory unreachable: ${e instanceof Error ? e.name : 'error'}` }))
      .then((a) => {
        res.writeHead(a.status, { 'content-type': a.type, 'content-length': a.body.length })
        res.end(a.body)
      })
      .catch(() => res.destroy())
  })
  server.requestTimeout = 0
  await new Promise<void>((done, fail) => {
    server.once('error', fail)
    server.listen(o.port, '127.0.0.1', () => {
      server.off('error', fail)
      done()
    })
  })
  const timer = setInterval(() => void drain(), o.drainEveryMs ?? DRAIN_EVERY_MS)
  timer.unref?.()
  return {
    port: (server.address() as AddressInfo).port,
    waiting: () => o.outbox.size(),
    drain,
    async close() {
      closed = true
      clearInterval(timer)
      server.closeAllConnections()
      await new Promise<void>((done) => server.close(() => done()))
      await draining?.catch(() => undefined)
    }
  }
}
