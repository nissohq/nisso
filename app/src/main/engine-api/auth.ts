import { EventEmitter } from 'node:events'
import { untilAborted } from './deadline'
import type { Tokens, TokenStore } from './token-store'

export type AuthState = 'signed-out' | 'signed-in' | 'refreshing'

export class AuthRequiredError extends Error {
  constructor(message = 'Authentication required') {
    super(message)
    this.name = 'AuthRequiredError'
  }
}

export class ServerUnreachableError extends Error {
  constructor(message = 'server unreachable') {
    super(message)
    this.name = 'ServerUnreachableError'
  }
}

const REFRESH_MARGIN_S = 60
/** Refresh request deadline (fetch + body). */
export const AUTH_TIMEOUT_MS = 15_000
/** The refresh token itself was rejected: same as session_expired. 429 and 5xx are transient. */
const REFRESH_REJECTED = new Set([400, 401, 403, 422])

function parseBearer(json: unknown): Tokens {
  const o = json as Record<string, unknown> | null
  if (
    !o ||
    typeof o !== 'object' ||
    typeof o.access_token !== 'string' || !o.access_token ||
    typeof o.refresh_token !== 'string' || !o.refresh_token ||
    typeof o.expires_at !== 'number' || !Number.isFinite(o.expires_at) ||
    typeof o.provider !== 'string' ||
    typeof o.user_id !== 'string'
  ) {
    throw new Error('Malformed token response')
  }
  return {
    accessToken: o.access_token,
    refreshToken: o.refresh_token,
    expiresAt: o.expires_at,
    provider: o.provider,
    userId: o.user_id
  }
}

export interface AuthOptions {
  /** The built-in engine's loopback-only serve: no login, no token, always signed in (Own decision, verified in Task 15). */
  noAuth?: boolean
  /** The built-in engine's generated serve token (the default for built-in): always sent, never refreshed. */
  staticToken?: string
}

export class AuthManager extends EventEmitter {
  state: AuthState
  private refreshing: Promise<void> | null = null
  private readonly noAuth: boolean
  private readonly staticToken: string | null

  constructor(
    private readonly baseUrl: string,
    private readonly store: TokenStore,
    private readonly fetchFn: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
    private readonly timeoutMs: number = AUTH_TIMEOUT_MS,
    opts: AuthOptions = {}
  ) {
    super()
    this.noAuth = opts.noAuth === true
    this.staticToken = opts.staticToken || null
    this.state = this.noAuth || this.staticToken || store.load() ? 'signed-in' : 'signed-out'
  }

  private setState(s: AuthState): void {
    if (this.state === s) return
    this.state = s
    this.emit('state', s)
  }

  /** The built-in engine's generated serve token is in use (no login, nothing to refresh). */
  get usesStaticToken(): boolean {
    return this.staticToken !== null
  }

  /** '' with noAuth: the caller then sends no Authorization header. */
  async getAccessToken(): Promise<string> {
    if (this.noAuth) return ''
    if (this.staticToken) return this.staticToken
    let t = this.store.load()
    if (!t) {
      this.setState('signed-out')
      throw new AuthRequiredError()
    }
    if (t.expiresAt - this.now() / 1000 < REFRESH_MARGIN_S) {
      await this.forceRefresh()
      t = this.store.load()
      if (!t) throw new AuthRequiredError()
    }
    return t.accessToken
  }

  forceRefresh(): Promise<void> {
    if (this.noAuth || this.staticToken) return Promise.resolve()
    if (!this.refreshing) {
      this.refreshing = this.doRefresh().finally(() => {
        this.refreshing = null
      })
    }
    return this.refreshing
  }

  private async doRefresh(): Promise<void> {
    const t = this.store.load()
    if (!t) {
      this.setState('signed-out')
      throw new AuthRequiredError()
    }
    this.setState('refreshing')
    const signal = AbortSignal.timeout(this.timeoutMs)
    let res: Response
    try {
      res = await untilAborted(
        this.fetchFn(`${this.baseUrl}/auth/native/refresh`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ refresh_token: t.refreshToken, provider: t.provider }),
          signal
        }),
        signal
      )
    } catch (e) {
      if (this.superseded(t)) return this.dropStale()
      this.setState('signed-in')
      throw new ServerUnreachableError(e instanceof Error ? e.message : undefined)
    }
    if (this.superseded(t)) return this.dropStale()
    if (REFRESH_REJECTED.has(res.status)) {
      this.signOut()
      throw new AuthRequiredError('session_expired')
    }
    if (!res.ok) {
      this.setState('signed-in')
      throw new ServerUnreachableError(`Refresh failed with status ${res.status}`)
    }
    try {
      const body: unknown = await untilAborted(res.json(), signal)
      if (this.superseded(t)) return this.dropStale()
      this.acceptTokenResponse(body)
    } catch (e) {
      if (this.superseded(t)) return this.dropStale()
      this.setState('signed-in')
      throw new ServerUnreachableError(e instanceof Error ? e.message : undefined)
    }
  }

  private superseded(snapshot: Tokens): boolean {
    return this.store.load()?.refreshToken !== snapshot.refreshToken
  }

  // The session changed (sign-out or new login) while a refresh was in flight: discard its result.
  private dropStale(): void {
    if (!this.store.load()) throw new AuthRequiredError()
  }

  acceptTokenResponse(json: unknown): void {
    const tokens = parseBearer(json)
    this.store.save(tokens)
    this.setState('signed-in')
  }

  signOut(): void {
    this.refreshing = null
    this.store.clear()
    if (this.noAuth || this.staticToken) return
    this.setState('signed-out')
  }
}
