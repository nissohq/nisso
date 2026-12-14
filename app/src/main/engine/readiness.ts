import { LocalizedError } from '../../shared/i18n/errors'
import type { Engine, EngineStatus } from './types'

/** Engine installs in flight (the wizard's, Settings › Engine's or the test build's): the engine is on its way up. */
let installs = 0
export function trackEngineInstall<T>(p: Promise<T>): Promise<T> {
  installs++
  const done = () => void installs--
  p.then(done, done)
  return p
}

export interface GateOptions {
  /** How long a request waits for the engine at most (default 90 s). */
  maxWaitMs?: number
  /** `stopped`/`missing` with no install in flight still counts as "on the way" for this long (the start follows an
   * install, or the launch, by a moment). Default 3 s. */
  graceMs?: number
  pollMs?: number
}

const UP: readonly EngineStatus[] = ['running', 'degraded']

/**
 * Built-in engine (coexist check 2026-12-10): the app's requests to the engine's serve wait while the engine is on its
 * way up (installing its core pack, starting) instead of failing with ServerUnreachableError, so the pollers start
 * working and the renderer's handlers answer once it runs. An engine that is not coming up fails at once with a
 * localized error. External engines are never gated.
 */
export function createEngineGate(engine: Pick<Engine, 'mode' | 'status' | 'on'>, o: GateOptions = {}): () => Promise<void> {
  const maxWaitMs = o.maxWaitMs ?? 90_000
  const graceMs = o.graceMs ?? 3_000
  const pollMs = o.pollMs ?? 250
  return () => {
    if (engine.mode !== 'builtin' || UP.includes(engine.status())) return Promise.resolve()
    const t0 = Date.now()
    let idleSince: number | null = null
    const onWay = (): boolean => {
      const s = engine.status()
      if (s === 'starting' || installs > 0) {
        idleSince = null
        return true
      }
      idleSince ??= Date.now()
      return Date.now() - idleSince < graceMs
    }
    if (!onWay() && graceMs <= 0) return Promise.reject(new LocalizedError('engine.notRunning'))
    return new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setInterval> | null = null
      let off: () => void = () => undefined
      const finish = (err?: Error) => {
        if (timer) clearInterval(timer)
        off()
        if (err) reject(err)
        else resolve()
      }
      const check = () => {
        if (UP.includes(engine.status())) return finish()
        if (Date.now() - t0 >= maxWaitMs) return finish(new LocalizedError('engine.stillStarting'))
        if (!onWay()) return finish(new LocalizedError('engine.notRunning'))
      }
      off = engine.on('status', check)
      timer = setInterval(check, pollMs)
    })
  }
}
