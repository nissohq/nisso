import { join } from 'node:path'
import * as z from 'zod'
import { StateFile } from '../../main/state-file'

/** Which of the two machines (docs/superpowers/specs/2026-12-22-memory-home-design.md). */
export type Side = 'mac' | 'vps'
export const otherSide = (s: Side): Side => (s === 'mac' ? 'vps' : 'mac')

/**
 * One machine's record of where the Hindsight memory lives. No file: one machine, nothing of this runs.
 * `copying`: the other machine has no full copy yet (its reads go to the home). `hold`: a switch is under way, writes
 * wait in the outbox on both machines.
 */
export interface MemoryHome {
  version: 1
  /** Raised by every switch; the higher one wins. */
  epoch: number
  self: Side
  home: Side
  copying: boolean
  hold: boolean
}

const Schema = z.object({
  version: z.literal(1),
  epoch: z.number().int().positive(),
  self: z.enum(['mac', 'vps']),
  home: z.enum(['mac', 'vps']),
  copying: z.boolean(),
  hold: z.boolean()
})

export const MEMORY_HOME_FILE = 'memory-home.json'
export const memoryHomeFile = (dataDir: string): string => join(dataDir, MEMORY_HOME_FILE)

export function readMemoryHome(dataDir: string): MemoryHome | null {
  const r = Schema.safeParse(new StateFile(memoryHomeFile(dataDir)).read<unknown>(null))
  return r.success ? r.data : null
}

export function writeMemoryHome(dataDir: string, s: MemoryHome): void {
  new StateFile(memoryHomeFile(dataDir)).write(Schema.parse(s), 0o600)
}

export function removeMemoryHome(dataDir: string): void {
  new StateFile(memoryHomeFile(dataDir)).remove()
}

export const isHome = (s: MemoryHome): boolean => s.home === s.self
