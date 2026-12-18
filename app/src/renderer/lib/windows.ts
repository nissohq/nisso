import { LIFECYCLE_EVENT } from '../hooks/useBotNames'
import { applyChatFontSize, CHAT_FONT_KEY, loadChatFontSize } from './chatFont'

/** Nisso has more than one window (the edge tab, its chat): what changes in one of them reaches the others at once. */
export function followOtherWindows(): void {
  window.addEventListener('storage', (e) => {
    if (e.key === CHAT_FONT_KEY) applyChatFontSize(loadChatFontSize())
  })
  // A bot created, renamed, paused or deleted.
  const others = new BroadcastChannel(LIFECYCLE_EVENT)
  window.addEventListener(LIFECYCLE_EVENT, (e) => {
    if (!(e as CustomEvent<{ relayed?: boolean } | null>).detail?.relayed) others.postMessage(null)
  })
  others.onmessage = () => window.dispatchEvent(new CustomEvent(LIFECYCLE_EVENT, { detail: { relayed: true } }))
}
