import type { PresenceInfo } from '../shared/ipc'
import type { Presence } from './presence'

export const PRESENCE_TICK_MS = 60_000

export interface PresenceWiringDeps {
  /** Null until the services are up: focus before that is caught up by the caller (wake()). */
  presence(): Presence | null
  send(info: PresenceInfo): void
  windowFocused(): boolean
}

/**
 * Electron-free glue between window focus / power events and Presence: the window coming to the front
 * measures the time away and tells the renderer; while it stays focused `seen()` is refreshed every minute;
 * blur, hide, close, sleep and lock stop the ticker and record the moment.
 */
export function createPresenceWiring(d: PresenceWiringDeps) {
  let timer: ReturnType<typeof setInterval> | null = null
  const focus = (): void => {
    const p = d.presence()
    if (!p) return
    d.send(p.focus())
    timer ??= setInterval(() => d.presence()?.seen(), PRESENCE_TICK_MS)
  }
  const seen = (): void => {
    if (timer) clearInterval(timer)
    timer = null
    d.presence()?.seen()
  }
  /** Resume / unlock: the window may still be in front (no focus event), so measure again if it is. */
  const wake = (): void => {
    if (d.windowFocused()) focus()
  }
  return { focus, seen, wake }
}
