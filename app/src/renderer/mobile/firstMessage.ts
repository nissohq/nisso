import type { ChatStart } from '../chat/start'

/** What a new conversation opens with when it was started on another screen (Home's composer). */
export interface FirstMessage {
  profile: string
  text: string
  send: boolean
  start?: ChatStart
}

// The hash carries only the route, so the message travels here: set just before the navigation, read by the new
// conversation when it mounts, and dropped as soon as any other screen shows.
let waiting: FirstMessage | null = null

export const setFirstMessage = (m: FirstMessage | null): void => {
  waiting = m
}

/** Does not remove it: rendering must stay free of side effects (the reader clears it in an effect). */
export const peekFirstMessage = (profile: string): FirstMessage | null => (waiting?.profile === profile ? waiting : null)
