import fs from 'node:fs'
import * as z from 'zod'
import { StateFile } from '../state-file'
import { assertBuiltinPath, type BuiltinLayout } from './paths'
import type { ChildRecord } from './reap'

const id = z.string().nullable()
const port = z.number().int().positive().nullable()
const EngineStateSchema = z.object({
  core: z.object({
    active: id,
    previous: id,
    activatedAt: z.number().nullable(),
    /** Set with an upgrade switch, cleared on commit or rollback: a pending verify after a crash (older files: none). */
    verifying: id.default(null),
    /** The `snapshots/` dir of the home taken before that switch. */
    snapshot: id.default(null),
    /** A rollback is restoring the snapshot (home.tmp, then swap): a launch finishes it. */
    rollingBack: z.boolean().default(false)
  }),
  memory: z.object({ active: id }),
  /** The memory-local pack (nisso_memory's local embedder; older files: none). */
  memoryLocal: z.object({ active: id }).default({ active: null }),
  /** postgres: the engine pg0's port, picked once and passed explicitly; llmBridge: the built-in Hindsight's LLM bridge
   * (older files: neither). */
  ports: z.object({
    serve: port, hindsight: port, postgres: port.default(null), llmBridge: port.default(null),
    /** The memory on two machines (core/memhome): Hindsight behind the gate, the other machine's gate and Postgres through
     * the tunnel. */
    hindsightInner: port.default(null), peerGate: port.default(null), peerPostgres: port.default(null)
  }),
  lastHealthyAt: z.number().nullable(),
  /** The pinned core pack that was rolled back: never retried automatically (older files: none). */
  upgradeFailed: z.object({ target: z.string(), failedAt: z.number() }).nullable().default(null),
  /** Groups of the running children, for reaping after a crash (older files have none). */
  children: z
    .array(z.object({ name: z.enum(['hindsight', 'serve', 'gateway', 'llm-bridge']), pgid: z.number().int(), startedAt: z.number(), cmd: z.string() }))
    .default([])
})

/** The built-in engine's own state (`<userData>/engine/state.json`). */
export interface EngineState {
  core: { active: string | null; previous: string | null; activatedAt: number | null; verifying: string | null; snapshot: string | null; rollingBack: boolean }
  memory: { active: string | null }
  memoryLocal: { active: string | null }
  ports: { serve: number | null; hindsight: number | null; postgres: number | null; llmBridge: number | null; hindsightInner: number | null; peerGate: number | null; peerPostgres: number | null }
  lastHealthyAt: number | null
  upgradeFailed: { target: string; failedAt: number } | null
  children: ChildRecord[]
}

export const defaultEngineState = (): EngineState => ({
  core: { active: null, previous: null, activatedAt: null, verifying: null, snapshot: null, rollingBack: false },
  memory: { active: null },
  memoryLocal: { active: null },
  ports: { serve: null, hindsight: null, postgres: null, llmBridge: null, hindsightInner: null, peerGate: null, peerPostgres: null },
  lastHealthyAt: null,
  upgradeFailed: null,
  children: []
})

/** The built-in engine has an active Hindsight (memory) pack: the prefs' boolean-memory migration asks (spec §11). */
export const memoryPackActiveIn = (layout: BuiltinLayout): boolean => readEngineState(layout).memory.active !== null

/** The state, or defaults when the file is missing or invalid. */
export function readEngineState(layout: BuiltinLayout): EngineState {
  const r = EngineStateSchema.safeParse(new StateFile(layout.stateFile).read<unknown>(null))
  return r.success ? r.data : defaultEngineState()
}

/** Atomic write (tmp + rename), inside the engine root only. */
export function writeEngineState(layout: BuiltinLayout, s: EngineState): void {
  new StateFile(assertBuiltinPath(layout.stateFile, layout)).write(s)
}

/** Removes the pack dir `id` when the current state no longer references it (active, previous, the one being verified,
 * the memory and memory-local packs): a pack dir never outlives its last reference. Call after the state write that dropped it. */
export function dropUnreferencedPack(layout: BuiltinLayout, id: string | null): void {
  if (!id) return
  const s = readEngineState(layout)
  if ([s.core.active, s.core.previous, s.core.verifying, s.memory.active, s.memoryLocal.active].includes(id)) return
  try {
    fs.rmSync(assertBuiltinPath(layout.runtime(id), layout), { recursive: true, force: true })
  } catch (e) {
    console.error('Engine: could not remove an unused pack:', e instanceof Error ? e.message : e)
  }
}
