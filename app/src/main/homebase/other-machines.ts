import { EventEmitter } from 'node:events'
import { machineId } from '../../core/homebase/machine-id'
import type { InboxItem } from '../../shared/inbox'
import { botsOf, waitingItems, type MachineState, type OtherMachine, type OtherWork } from '../../shared/machines-inbox'

export const LOOK_MS = 20_000

export interface OtherMachinesDeps {
  /** The VPS that is this Mac's now, reached with its own key; null: there is none. */
  vps(): { id: string } | null
  /** Null: an older server, which does not say. */
  ask(): Promise<MachineState | null>
  now?: () => number
}

/** What the last look found. `state` null: the server answered but is too old to say. */
export interface Look {
  id: string
  at: number
  state: MachineState | null
}

/**
 * What the owner's VPS says of itself, asked every 20 s apart from the sync (whose pass may take minutes, and which a
 * separate VPS has not). While it does not answer, what it said last stays: it still waits there.
 */
export class OtherMachines extends EventEmitter<{ changed: [OtherMachine[]]; look: [Look] }> {
  private last: Look | null = null
  private timer: ReturnType<typeof setTimeout> | undefined
  private running: Promise<void> | null = null
  private stopped = true

  constructor(private readonly d: OtherMachinesDeps) {
    super()
  }

  start(): void {
    if (!this.stopped) return
    this.stopped = false
    void this.look()
  }

  stop(): void {
    this.stopped = true
    clearTimeout(this.timer)
  }

  list(): OtherMachine[] {
    const l = this.last
    return l?.state ? [{ id: l.id, kind: 'vps', items: l.state.items, names: l.state.names, ...(l.state.work ? { work: l.state.work } : {}) }] : []
  }

  /** Asks now; one question at a time. */
  look(): Promise<void> {
    this.running ??= this.ask().finally(() => {
      this.running = null
      clearTimeout(this.timer)
      if (!this.stopped) this.timer = setTimeout(() => void this.look(), LOOK_MS)
    })
    return this.running
  }

  private async ask(): Promise<void> {
    const vps = this.d.vps()
    if (!vps) return this.set(null)
    if (this.last && this.last.id !== vps.id) this.set(null)
    let state: MachineState | null
    try {
      state = await this.d.ask()
    } catch {
      return
    }
    // Taken away or replaced while it was asked.
    if (this.d.vps()?.id !== vps.id) return
    this.set({ id: vps.id, at: (this.d.now ?? Date.now)(), state })
    this.emit('look', this.last!)
  }

  private set(l: Look | null): void {
    const before = JSON.stringify(this.list())
    this.last = l
    const now = this.list()
    if (JSON.stringify(now) !== before) this.emit('changed', now)
  }
}

/** This Mac, as the VPS's page in its window shows it. */
export function macMachine(userData: string, own: InboxItem[], nameOf: (bot: string) => string, work: OtherWork | null = null): OtherMachine[] {
  const items = waitingItems(own)
  return [{ id: machineId(userData), kind: 'mac', items, names: Object.fromEntries(botsOf(items, work).map((w) => [w, nameOf(w)])), ...(work ? { work } : {}) }]
}

let current: OtherMachines | null = null
export const setOtherMachines = (m: OtherMachines | null): void => {
  current = m
}
export const otherMachines = (): OtherMachines | null => current
