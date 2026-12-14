import { EventEmitter } from 'node:events'
import type WebSocket from 'ws'
import { EngineHttpError, type EngineHttp } from '../engine-api/http'
import { openEngineSocket, WsUpgradeError } from '../engine-api/ws'

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown
  ) {
    super(message)
    this.name = 'RpcError'
  }
}

export class SocketClosedError extends Error {
  constructor(message = 'socket closed') {
    super(message)
    this.name = 'SocketClosedError'
  }
}

export interface ChatSocketOptions {
  /** Interval of gateway.ping (default 15 000 ms). Two unanswered pings in a row force a reconnect. */
  pingMs?: number
  backoffMs?: number[]
  /** Called on close code 4401/1008, or a 401/403 ticket fetch / upgrade, before reconnecting (e.g. auth.forceRefresh). */
  onAuthRejected?: () => Promise<void>
}

export type ChatSocketStatus = 'connecting' | 'live' | 'reconnecting' | 'unsupported'

export interface ChatEvent {
  type: string
  session_id: string | undefined
  payload: any
  seq: number | undefined
}

export interface ServerRequest {
  id: string
  method: string
  params: any
}

const DEFAULT_BACKOFF = [500, 1000, 2000, 5000, 10000]
const DEFAULT_PING_MS = 15_000
const DEFAULT_READY_TIMEOUT_MS = 10_000

/** A connect failure that means "your credentials were refused" (ticket fetch or upgrade 401/403). */
function isAuthFailure(e: unknown): boolean {
  const status = e instanceof EngineHttpError ? e.status : e instanceof WsUpgradeError ? e.statusCode : undefined
  return status === 401 || status === 403
}
const MAX_MISSED_PINGS = 2

interface Pending {
  resolve: (v: any) => void
  reject: (e: Error) => void
  timer: ReturnType<typeof setTimeout>
}

/**
 * Durable JSON-RPC client over the engine `/api/ws` socket. One socket, auto-reconnect with a fresh
 * ticket each time. Calls made while the socket is down are rejected, never queued.
 */
export class ChatSocket extends EventEmitter {
  private readonly backoff: number[]
  private readonly pingMs: number
  private readonly pending = new Map<number, Pending>()
  private ws?: WebSocket
  private nextId = 1
  private generation = 0
  private started = false
  private unsupported = false
  private attempt = 0
  private everLive = false
  private lastStatus?: ChatSocketStatus
  private reconnectTimer?: ReturnType<typeof setTimeout>
  private pingTimer?: ReturnType<typeof setInterval>
  private pingId?: number
  private missedPings = 0

  constructor(
    private readonly baseUrl: string,
    private readonly http: EngineHttp,
    private readonly opts: ChatSocketOptions = {}
  ) {
    super()
    this.backoff = opts.backoffMs && opts.backoffMs.length ? opts.backoffMs : DEFAULT_BACKOFF
    this.pingMs = opts.pingMs ?? DEFAULT_PING_MS
  }

  /** Opens the socket. Resolves once the first attempt finished (open, or failed and scheduled for retry). */
  async start(): Promise<void> {
    if (this.started) return
    this.started = true
    this.unsupported = false
    this.everLive = false
    this.attempt = 0
    this.setStatus('connecting')
    await this.connect(this.generation)
  }

  /** Resolves when the socket is live (waits through start/reconnect); rejects after `timeoutMs`, when unsupported, or when stopped meanwhile. */
  whenReady(timeoutMs = DEFAULT_READY_TIMEOUT_MS): Promise<void> {
    if (this.started && this.lastStatus === 'live' && this.ws?.readyState === 1) return Promise.resolve()
    if (this.unsupported) return Promise.reject(new RpcError(-32001, 'unsupported'))
    return new Promise<void>((resolve, reject) => {
      const done = (err?: Error): void => {
        clearTimeout(timer)
        this.off('status', onStatus)
        this.off('stopped', onStopped)
        if (err) reject(err)
        else resolve()
      }
      const onStatus = (s: ChatSocketStatus): void => {
        if (s === 'live') done()
        else if (s === 'unsupported') done(new RpcError(-32001, 'unsupported'))
      }
      const onStopped = (): void => done(new SocketClosedError())
      const timer = setTimeout(() => done(new RpcError(-32000, 'not live')), timeoutMs)
      this.on('status', onStatus)
      this.on('stopped', onStopped)
    })
  }

  stop(): void {
    this.started = false
    this.generation++
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = undefined
    this.clearPing()
    this.detach()
    this.rejectAll(() => new SocketClosedError())
    this.lastStatus = undefined
    this.safeEmit('stopped')
  }

  call<T = unknown>(method: string, params: object, timeoutMs = 30_000): Promise<T> {
    if (this.unsupported) return Promise.reject(new RpcError(-32001, 'unsupported'))
    const ws = this.ws
    if (!ws || ws.readyState !== 1) return Promise.reject(new SocketClosedError())
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new RpcError(-32000, 'timeout'))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
      } catch {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new SocketClosedError())
      }
    })
  }

  /** Answers a server-initiated request (`srq-…`). */
  reply(id: string, result: object): void {
    const ws = this.ws
    if (!ws || ws.readyState !== 1) return
    try {
      ws.send(JSON.stringify({ jsonrpc: '2.0', id, result }))
    } catch {
      // socket is going down; the server cancels the request itself
    }
  }

  /** Refuses a server-initiated request with a JSON-RPC error. */
  replyError(id: string, code: number, message: string): void {
    const ws = this.ws
    if (!ws || ws.readyState !== 1) return
    try {
      ws.send(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }))
    } catch {
      // socket is going down; the server cancels the request itself
    }
  }

  private gone(gen: number): boolean {
    return !this.started || gen !== this.generation
  }

  private setStatus(s: ChatSocketStatus): void {
    if (s === this.lastStatus) return
    this.lastStatus = s
    this.safeEmit('status', s)
  }

  private safeEmit(event: string, ...args: unknown[]): void {
    try {
      this.emit(event, ...args)
    } catch (e) {
      console.error(`[chat-socket] '${event}' listener threw`, e)
    }
  }

  private detach(): void {
    const ws = this.ws
    this.ws = undefined
    if (!ws) return
    ws.removeAllListeners()
    ws.on('error', () => {})
    ws.terminate()
  }

  private rejectAll(mk: () => Error): void {
    const all = [...this.pending.values()]
    this.pending.clear()
    for (const p of all) {
      clearTimeout(p.timer)
      p.reject(mk())
    }
  }

  private clearPing(): void {
    if (this.pingTimer) clearInterval(this.pingTimer)
    this.pingTimer = undefined
    this.pingId = undefined
    this.missedPings = 0
  }

  private async connect(gen: number): Promise<void> {
    if (this.gone(gen)) return
    try {
      // gateway.ready is sent together with the upgrade, so the message listener must exist before 'open'
      const ws = await openEngineSocket(this.baseUrl, '/api/ws', {}, this.http, (w) => {
        // a stale attempt (stop/start meanwhile) must not take over the current socket
        if (this.gone(gen)) return
        this.ws = w
        w.on('message', (data) => this.onData(gen, w, data.toString()))
      })
      if (this.gone(gen) || this.ws !== ws) {
        ws.on('error', () => {})
        ws.terminate()
        return
      }
      ws.on('error', () => {})
      ws.on('close', (code) => void this.onClose(gen, ws, code))
    } catch (e) {
      if (this.gone(gen)) return
      if (this.ws && this.ws.readyState !== 1) this.ws = undefined
      if (isAuthFailure(e)) {
        console.warn('[chat-socket] connect refused (auth); refreshing before retry', e instanceof Error ? e.message : e)
        this.setStatus('reconnecting')
        try {
          await this.opts.onAuthRejected?.()
        } catch {
          // fall through to the normal backoff
        }
      }
      this.schedule(gen)
    }
  }

  private schedule(gen: number): void {
    if (this.gone(gen) || this.unsupported) return
    this.setStatus('reconnecting')
    const delay = this.backoff[Math.min(this.attempt++, this.backoff.length - 1)]
    this.reconnectTimer = setTimeout(() => void this.connect(gen), delay)
  }

  private async onClose(gen: number, ws: WebSocket, code: number): Promise<void> {
    if (this.gone(gen) || this.ws !== ws) return
    this.ws = undefined
    this.clearPing()
    this.rejectAll(() => new SocketClosedError())
    if (this.unsupported) return
    this.setStatus('reconnecting')
    if (code === 4401 || code === 1008) {
      try {
        await this.opts.onAuthRejected?.()
      } catch {
        // fall through to the normal backoff
      }
    }
    this.schedule(gen)
  }

  private onData(gen: number, ws: WebSocket, raw: string): void {
    if (this.gone(gen) || this.ws !== ws) return
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      let msg: unknown
      try {
        msg = JSON.parse(line)
      } catch {
        console.warn('[chat-socket] ignoring invalid JSON line')
        continue
      }
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
        console.warn('[chat-socket] ignoring non-object frame')
        continue
      }
      try {
        this.dispatch(gen, ws, msg as Record<string, any>)
      } catch (e) {
        console.error('[chat-socket] frame handler threw', e)
      }
    }
  }

  private dispatch(gen: number, ws: WebSocket, m: Record<string, any>): void {
    if (m.method === undefined && m.id !== undefined && ('result' in m || 'error' in m)) {
      this.onResponse(m)
    } else if (m.method === 'event') {
      this.onEvent(gen, ws, m.params)
    } else if (typeof m.method === 'string' && m.id !== undefined) {
      if (this.listenerCount('request') === 0) {
        // nobody can answer: refuse at once instead of leaving the agent waiting
        console.warn(`[chat-socket] no handler for server request '${m.method}'; refusing`)
        try {
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'no handler' } }))
        } catch {
          // socket is going down
        }
        return
      }
      this.safeEmit('request', { id: String(m.id), method: m.method, params: m.params })
    }
  }

  private onResponse(m: Record<string, any>): void {
    if (m.id === this.pingId) {
      this.pingId = undefined
      this.missedPings = 0
    }
    const p = typeof m.id === 'number' ? this.pending.get(m.id) : undefined
    if (!p) return
    this.pending.delete(m.id)
    clearTimeout(p.timer)
    if (m.error) {
      const e = m.error as { code?: unknown; message?: unknown; data?: unknown }
      p.reject(new RpcError(typeof e.code === 'number' ? e.code : -32603, String(e.message ?? 'error'), e.data))
    } else {
      p.resolve(m.result)
    }
  }

  private onEvent(gen: number, ws: WebSocket, params: any): void {
    if (!params || typeof params.type !== 'string') return
    if (params.type === 'gateway.ready') {
      this.onReady(gen, ws, params.payload ?? {})
      return
    }
    this.safeEmit('event', { type: params.type, session_id: params.session_id, payload: params.payload, seq: params.seq })
  }

  private onReady(gen: number, ws: WebSocket, payload: Record<string, any>): void {
    if (payload.session_authority === true) {
      this.unsupported = true
      this.clearPing()
      this.rejectAll(() => new RpcError(-32001, 'unsupported'))
      this.detach()
      this.setStatus('unsupported')
      return
    }
    const reconnect = this.everLive
    this.everLive = true
    this.attempt = 0
    this.setStatus('live')
    this.safeEmit('ready', payload)
    this.call('client.capabilities', { server_requests: true }, 10_000).catch((e) => {
      // Without it the server sends no approval/clarify requests: the agent would wait on them.
      console.error('[chat-socket] client.capabilities failed', e instanceof Error ? e.message : e)
    })
    this.startPing(gen, ws)
    if (reconnect) this.safeEmit('reconnected')
  }

  private startPing(gen: number, ws: WebSocket): void {
    this.clearPing()
    this.pingTimer = setInterval(() => {
      if (this.gone(gen) || this.ws !== ws) return
      if (this.pingId !== undefined && ++this.missedPings >= MAX_MISSED_PINGS) {
        // detach first so the close handler does not race our own reconnect
        void this.onClose(gen, ws, 1006)
        ws.on('error', () => {})
        ws.terminate()
        return
      }
      this.pingId = this.nextId // call() takes this id
      this.call('gateway.ping', {}, this.pingMs).catch(() => {})
    }, this.pingMs)
  }
}
