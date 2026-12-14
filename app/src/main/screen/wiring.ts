// The one Screen hold of the app: pushed to the windows on every change, kept alive by the owner's own activity on the
// Mac (system idle time), and given the 2 min grace when the app window closes, as the browser's explicit hold.
import { powerMonitor } from 'electron'
import { IPC } from '../../shared/ipc'
import { broadcaster } from '../broadcast-electron'
import { ScreenHold } from './hold'

/** How often the Mac's idle time is read while a hold exists, and what counts as "active" (seconds). */
const POLL_MS = 15_000
const ACTIVE_S = 20

let hold: ScreenHold | null = null
let poll: NodeJS.Timeout | null = null

export function appScreenHold(): ScreenHold {
  if (hold) return hold
  const h = new ScreenHold(() => {
    broadcaster.send(IPC.screenHoldChanged, h.state())
    if (h.any() && !poll) {
      poll = setInterval(() => {
        if (!h.any()) {
          if (poll) clearInterval(poll)
          poll = null
          return
        }
        try {
          if (powerMonitor.getSystemIdleTime() < ACTIVE_S) h.activity()
        } catch {
          /* no idle time: the hold simply ends after 5 min */
        }
      }, POLL_MS)
      poll.unref?.()
    }
  })
  hold = h
  return h
}

export function screenWindowHidden(): void {
  hold?.windowClosed()
}

export function screenWindowShown(): void {
  hold?.windowShown()
}
