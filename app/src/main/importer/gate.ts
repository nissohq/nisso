import { setTimeout as sleep } from 'node:timers/promises'
import { LocalizedError } from '../../shared/i18n/errors'
import type { ImportState } from '../../shared/importer'

export interface GateDeps {
  /** Of the import. */
  status(): ImportState['status']
  /** An update has ended, so an import that waited for it can go on. */
  onFree(): void
  /** For tests. */
  pollMs?: number
}

/** Keeps the import apart from an update of the engine, from a move of the home and from the setup of its VPS. */
export class ImportGate {
  private updates = 0
  private moves = 0
  /** The update that was asked for last. Never rejects. */
  private last: Promise<unknown> = Promise.resolve()

  constructor(private readonly d: GateDeps) {}

  get isUpdating(): boolean {
    return this.updates > 0
  }

  get isMoving(): boolean {
    return this.moves > 0
  }

  /** Runs an update once the import neither reads nor writes, and the updates before it are over. An import that only waits
   * does not hold it up: it may wait for this very update. Null, with nothing done, when the signal is aborted before. */
  update<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T | null> {
    const update = this.last.then(() => this.updateNow(fn, signal))
    this.last = update.catch(() => undefined)
    return update
  }

  private async updateNow<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T | null> {
    while (this.d.status() === 'running' && !signal?.aborted) await sleep(this.d.pollMs ?? 1_000, undefined, { signal }).catch(() => undefined)
    if (signal?.aborted) return null
    this.updates++
    try {
      return await fn()
    } finally {
      this.updates--
      if (!this.updates) this.d.onFree()
    }
  }

  /** Runs a move of the home, or what copies it to a VPS. It is refused while an import is not over, also one that waits: what that still has to bring
   * would stay behind. */
  async move<T>(fn: () => Promise<T>): Promise<T> {
    const status = this.d.status()
    if (status === 'running' || status === 'waiting') throw new LocalizedError('homebase.importRunning')
    this.moves++
    try {
      return await fn()
    } finally {
      this.moves--
    }
  }
}
