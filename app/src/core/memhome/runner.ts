import { join } from 'node:path'
import type { BuiltinLayout } from '../../main/engine/paths'
import { startGate, type Gate } from './gate'
import { Outbox } from './outbox'
import { isHome, readMemoryHome, type MemoryHome } from './state'

/** How Hindsight runs for a state: not at all (no copy yet), quiet (a copy, or held for a switch) or working. */
export type HindsightMode = 'off' | 'quiet' | 'working'
export function modeFor(s: MemoryHome): HindsightMode {
  if (!isHome(s)) return s.copying ? 'off' : 'quiet'
  return s.hold ? 'quiet' : 'working'
}

export const outboxDir = (layout: BuiltinLayout): string => join(layout.root, 'hindsight', 'outbox')

export interface RunnerStatus {
  applied: MemoryHome | null
  mode: HindsightMode | null
}

const same = (a: MemoryHome | null, b: MemoryHome | null): boolean => JSON.stringify(a) === JSON.stringify(b)

/**
 * One machine's Hindsight once the memory is on two: the gate on the address the bots know, and Hindsight behind it in
 * the mode the state asks for. Follows the state file; a changed mode restarts Hindsight only, the gate stays.
 */
export class MemoryRunner {
  private gate: Gate | null = null
  private mode: HindsightMode | null = null
  private applied: MemoryHome | null = null
  private work: Promise<void> = Promise.resolve()
  private closed = false
  readonly outbox: Outbox

  constructor(
    private readonly o: {
      dataDir: string
      layout: BuiltinLayout
      gatePort: number
      local: () => string
      peer: () => string
      /** Starts Hindsight on its inner port; resolves when it answers. */
      start: (quiet: boolean) => Promise<void>
      stop: () => Promise<void>
      /** Postgres without Hindsight, where nothing else starts it: the copy is laid down in it. */
      database?: () => Promise<void>
      details?: () => Record<string, unknown>
    }
  ) {
    this.outbox = new Outbox(outboxDir(o.layout))
  }

  status(): RunnerStatus {
    return { applied: this.applied, mode: this.mode }
  }

  waiting(): number {
    return this.outbox.size()
  }

  /** Brings everything in line with the state file; a second call meanwhile waits for its own turn. */
  follow(): Promise<void> {
    const next = this.work.then(() => this.step())
    this.work = next.catch(() => undefined)
    return next
  }

  /** Hindsight stops, `between` runs, Hindsight starts again. The gate stays open: what is said meanwhile waits on disk. */
  bounce(between: () => Promise<void>): Promise<void> {
    const next = this.work.then(async () => {
      if (this.mode !== null && this.mode !== 'off') await this.o.stop()
      this.mode = null
      await between()
      await this.step()
    })
    this.work = next.catch(() => undefined)
    return next
  }

  private async step(): Promise<void> {
    const s = readMemoryHome(this.o.dataDir)
    if (!s || this.closed) return
    this.gate ??= await startGate({
      port: this.o.gatePort,
      // Always the file's word: a hold counts from the moment it is written.
      state: () => readMemoryHome(this.o.dataDir) ?? s,
      local: this.o.local,
      peer: this.o.peer,
      outbox: this.outbox,
      details: () => ({ ...this.status(), ...this.o.details?.() })
    })
    const mode = modeFor(s)
    if (mode !== this.mode) {
      this.applied = null
      if (this.mode !== null && this.mode !== 'off') await this.o.stop()
      this.mode = null
      if (this.closed) return
      if (mode === 'off') await this.o.database?.()
      else await this.o.start(mode === 'quiet')
      this.mode = mode
    }
    if (!same(this.applied, s)) this.applied = s
    void this.gate.drain()
  }

  /** The gate closes; Hindsight is the caller's to stop. */
  async close(): Promise<void> {
    this.closed = true
    await this.work
    const g = this.gate
    this.gate = null
    this.mode = null
    this.applied = null
    await g?.close()
  }
}
