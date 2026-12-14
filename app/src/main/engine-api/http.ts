import { AuthManager, AuthRequiredError, ServerUnreachableError } from './auth'
import { untilAborted } from './deadline'

export class EngineHttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: string
  ) {
    super(`Engine HTTP ${status}`)
    this.name = 'EngineHttpError'
  }
}

type Query = Record<string, string | number | boolean | undefined>

/** Per-request deadline (fetch + body), covering each attempt of the 401 retry separately. */
export const HTTP_TIMEOUT_MS = 30_000

interface Attempt {
  res: Response
  signal: AbortSignal
}

const unreachable = (e: unknown) =>
  e instanceof ServerUnreachableError ? e : new ServerUnreachableError(e instanceof Error ? e.message : undefined)

export class EngineHttp {
  constructor(
    private readonly baseUrl: string,
    private readonly auth: AuthManager,
    private readonly fetchFn: typeof fetch = fetch,
    private readonly timeoutMs: number = HTTP_TIMEOUT_MS,
    /** Built-in engine: resolves once the engine is up (engine/readiness.ts); requests wait on it. */
    private readonly ready: () => Promise<void> = () => Promise.resolve()
  ) {}

  get<T>(path: string, query?: Query): Promise<T> {
    return this.request<T>('GET', path, undefined, query)
  }

  async getBinary(path: string, query?: Query): Promise<{ contentType: string; data: Buffer }> {
    const { res, signal } = await this.fetchOk('GET', path, undefined, query)
    return {
      contentType: res.headers.get('content-type') ?? 'application/octet-stream',
      data: Buffer.from(await this.body(res.arrayBuffer(), signal))
    }
  }

  /** `timeoutMs`: for a call that may take longer than the others. */
  send<T>(method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown, query?: Query, timeoutMs?: number): Promise<T> {
    return this.request<T>(method, path, body, query, timeoutMs)
  }

  /** The query that authenticates a WebSocket upgrade. The built-in serve's static token goes as `?token=`: on its
   * loopback (ungated) dashboard POST /api/auth/ws-ticket has no session to mint from and answers 401. A login
   * uses a fresh single-use ticket. */
  async wsAuth(): Promise<Record<string, string>> {
    if (this.auth.usesStaticToken) {
      await this.ready()
      return { token: await this.auth.getAccessToken() }
    }
    return { ticket: await this.wsTicket() }
  }

  async wsTicket(): Promise<string> {
    const r = await this.send<{ ticket: string }>('POST', '/api/auth/ws-ticket')
    return r.ticket
  }

  private url(path: string, query?: Query): string {
    const qs = new URLSearchParams()
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined) qs.append(k, String(v))
    }
    const s = qs.toString()
    return `${this.baseUrl}${path}${s ? `?${s}` : ''}`
  }

  /** Reads a response body within the request's deadline. */
  private async body<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
    try {
      return await untilAborted(p, signal)
    } catch (e) {
      throw unreachable(e)
    }
  }

  private async attempt(method: string, path: string, body: unknown, query?: Query, timeoutMs = this.timeoutMs): Promise<Attempt> {
    await this.ready()
    const token = await this.auth.getAccessToken()
    const headers: Record<string, string> = { Accept: 'application/json' }
    // An empty token is the built-in engine's no-auth loopback serve (AuthManager noAuth).
    if (token) headers.Authorization = `Bearer ${token}`
    const signal = AbortSignal.timeout(timeoutMs)
    const init: RequestInit = { method, headers, signal }
    if (body instanceof FormData) {
      init.body = body // multipart: fetch sets the boundary Content-Type itself
    } else if (body !== undefined) {
      headers['Content-Type'] = 'application/json'
      init.body = JSON.stringify(body)
    }
    try {
      return { res: await untilAborted(this.fetchFn(this.url(path, query), init), signal), signal }
    } catch (e) {
      throw unreachable(e)
    }
  }

  /** One request with the 401 refresh-and-retry; resolves only for ok responses. */
  private async fetchOk(method: string, path: string, body?: unknown, query?: Query, timeoutMs?: number): Promise<Attempt> {
    let a = await this.attempt(method, path, body, query, timeoutMs)
    if (a.res.status === 401) {
      await this.auth.forceRefresh()
      a = await this.attempt(method, path, body, query, timeoutMs)
      if (a.res.status === 401) {
        this.auth.signOut()
        throw new AuthRequiredError()
      }
    }
    if (!a.res.ok) throw new EngineHttpError(a.res.status, await this.body(a.res.text(), a.signal).catch(() => ''))
    return a
  }

  private async request<T>(method: string, path: string, body?: unknown, query?: Query, timeoutMs?: number): Promise<T> {
    const { res, signal } = await this.fetchOk(method, path, body, query, timeoutMs)
    if (res.status === 204) return undefined as T
    const text = await this.body(res.text(), signal)
    return (text ? JSON.parse(text) : undefined) as T
  }
}
