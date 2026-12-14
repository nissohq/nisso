import fs from 'node:fs'
import { join } from 'node:path'
import { isMemoryProfile } from '../../shared/memory-view'
import type { BuiltinLayout } from './paths'
import type { Engine } from './types'

/**
 * Turns the gateway is running now, from each profile's `gateway_state.json` (engine gateway/status.py writes
 * `active_agents` at every turn boundary). Unreadable or missing counts as none.
 */
export function gatewayActiveAgents(layout: BuiltinLayout): number {
  const homes = [layout.home]
  try {
    for (const p of fs.readdirSync(join(layout.home, 'profiles'))) if (isMemoryProfile(p)) homes.push(join(layout.home, 'profiles', p))
  } catch {
    /* no profiles */
  }
  let n = 0
  for (const h of homes) {
    try {
      const v = (JSON.parse(fs.readFileSync(join(h, 'gateway_state.json'), 'utf8')) as { active_agents?: unknown }).active_agents
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) n += v
    } catch {
      /* none */
    }
  }
  return n
}

export interface IdleRestartOptions {
  engine: Engine
  /** A chat turn or a gateway session is running: a restart now would kill it. */
  busy: () => boolean
  pollMs?: number
  /** How long an in-flight start may stay `starting` before the restart goes ahead anyway. */
  startingMaxMs?: number
  sleep?: (ms: number) => Promise<void>
}

const up = (e: Engine): boolean => e.status() === 'running' || e.status() === 'degraded' || e.status() === 'starting'

/**
 * A restart that never kills a turn (review I4): it waits for an in-flight start to settle, then until nothing is busy,
 * then stops and starts the engine. Calls while one is pending join it. An engine that stopped meanwhile is left
 * alone (its next start picks the change up).
 */
export function idleRestarter(o: IdleRestartOptions): () => Promise<void> {
  const pollMs = o.pollMs ?? 5_000
  const startingMaxMs = o.startingMaxMs ?? 120_000
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  let pending: Promise<void> | null = null
  const run = async (): Promise<void> => {
    for (let waited = 0; o.engine.status() === 'starting' && waited < startingMaxMs; waited += pollMs) await sleep(pollMs)
    while (up(o.engine) && safeBusy(o.busy)) await sleep(pollMs)
    if (!up(o.engine)) return
    await o.engine.stop()
    await o.engine.start()
  }
  return () => {
    pending ??= run().finally(() => {
      pending = null
    })
    return pending
  }
}

function safeBusy(busy: () => boolean): boolean {
  try {
    return busy()
  } catch {
    return false
  }
}
