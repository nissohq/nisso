import { createExternalEngine } from './external'
import { protectedEngineHomes, realEngineHome } from './paths'
import type { Engine } from './types'

let engine: Engine | null = null
let fallback: Engine | null = null

/** The app's one engine, set at start (Task 11). */
export function setCurrentEngine(e: Engine): void {
  engine = e
}

/** The current engine. Until one is set: the external engine on the user's own engine home (today's behaviour). */
export function currentEngine(): Engine {
  if (engine) return engine
  const home = realEngineHome()
  if (!fallback || fallback.home() !== home) fallback = createExternalEngine({ home })
  return fallback
}

export function resetCurrentEngineForTests(): void {
  engine = null
  fallback = null
}

/** Engine homes protective checks refuse: the user's own (`~/.hermes`, `HERMES_HOME`) and, in built-in mode, the engine's. */
export function guardedEngineHomes(home?: string): string[] {
  const homes = protectedEngineHomes(home)
  const e = currentEngine()
  if (e.mode === 'builtin' && !homes.includes(e.home())) homes.push(e.home())
  return homes
}
