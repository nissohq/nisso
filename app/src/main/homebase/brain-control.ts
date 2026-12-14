import { join } from 'node:path'
import { BRAIN_FILES } from '../../core/move/brain-archive'
import { freezeStateFiles } from '../state-file'

/** The running Mac brain's background (pollers, timers, feed); registered by main/index.ts once it runs. */
let stopBackground: (() => void) | null = null
let stopped = false

export function setBackgroundStop(stop: (() => void) | null): void {
  stopBackground = stop
  stopped = false
}

/** True once a move stopped the background: only a relaunch brings it back (the start plan decides then). */
export const backgroundStopped = (): boolean => stopped

/**
 * I5: the Mac side's real brain hooks. stopTimers ends the background (no poller or timer changes a store after the
 * backup); setReadOnly freezes the brain files (the stores cannot write them); startTimers asks for the relaunch that
 * restarts the background under the right start plan.
 */
export function macBrain(userData: string, o: { relaunchLater: () => void }) {
  let thaw: (() => void) | null = null
  return {
    stopTimers: () => {
      if (stopped) return
      stopped = true
      try {
        stopBackground?.()
      } catch (e) {
        console.error('Background stop failed:', e instanceof Error ? e.message : e)
      }
    },
    startTimers: () => {
      if (stopped) o.relaunchLater()
    },
    setReadOnly: (on: boolean) => {
      if (on) thaw ??= freezeStateFiles(BRAIN_FILES.map((f) => (f.endsWith('/') ? `${join(userData, f)}/` : join(userData, f))))
      else {
        thaw?.()
        thaw = null
      }
    }
  }
}

/**
 * A Mac target's running app still holds its guest-time stores in memory until the relaunch that follows the move:
 * after go-live the brain files stay frozen, so nothing stale lands on the restored files before that relaunch.
 */
export function frozenUntilRelaunch<S extends { goLive(): Promise<void> }>(side: S, brain: { setReadOnly(on: boolean): void }): S {
  return {
    ...side,
    goLive: async () => {
      await side.goLive()
      brain.setReadOnly(true)
    }
  }
}
