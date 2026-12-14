import { EventEmitter } from 'node:events'
import type { AuthManager } from './auth'
import type { ConnState, FeedHealth } from '../../shared/ipc'

export type { ConnState }

const UP_INTERVAL_MS = 10_000
const DOWN_INTERVAL_MS = 3_000

export class Connection extends EventEmitter {
  state: ConnState
  private timer: NodeJS.Timeout | null = null
  private running = false
  private measured = false
  private checking: Promise<void> | null = null

  constructor(
    private readonly baseUrl: string,
    private readonly auth: AuthManager,
    private readonly fetchFn: typeof fetch = fetch
  ) {
    super()
    this.state = { server: 'down', auth: auth.state }
    auth.on('state', () => this.update({ auth: this.auth.state }))
  }

  start(): void {
    if (this.running) return
    this.running = true
    void this.tick()
  }

  stop(): void {
    this.running = false
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  /** Measures now (e.g. after a server restart) and restarts the schedule. */
  recheck(): Promise<void> {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    return this.running ? this.tick() : this.check()
  }

  private async tick(): Promise<void> {
    await this.check()
    if (!this.running) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => void this.tick(), this.state.server === 'up' ? UP_INTERVAL_MS : DOWN_INTERVAL_MS)
  }

  /** The current state; waits for the first health check to finish (no "down" flash at the start). */
  async getState(): Promise<ConnState> {
    if (!this.measured) await this.check()
    return this.state
  }

  check(): Promise<void> {
    if (!this.checking) {
      this.checking = this.doCheck().finally(() => {
        this.checking = null
      })
    }
    return this.checking
  }

  private async doCheck(): Promise<void> {
    try {
      const res = await this.fetchFn(`${this.baseUrl}/api/health`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(5_000)
      })
      if (!res.ok) throw new Error(`health ${res.status}`)
      let version: string | undefined
      try {
        const j = (await res.json()) as { version?: unknown }
        if (typeof j.version === 'string') version = j.version
      } catch {
        // health body is optional
      }
      this.update({ server: 'up', version })
    } catch {
      this.update({ server: 'down', version: undefined })
    }
    this.measured = true
  }

  /** Notification feed health from the background wiring (undefined: not running). */
  setFeed(feed: FeedHealth | undefined): void {
    this.update({ feed })
  }

  private update(patch: Partial<ConnState>): void {
    const next: ConnState = { ...this.state, ...patch }
    if (next.version === undefined) delete next.version
    if (next.feed === undefined) delete next.feed
    const same =
      next.server === this.state.server &&
      next.auth === this.state.auth &&
      next.version === this.state.version &&
      next.feed === this.state.feed
    this.state = next
    if (!same) this.emit('state', next)
  }
}
