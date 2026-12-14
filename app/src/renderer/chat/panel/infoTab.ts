// The chat Info panel's tabs, and the window event that opens one from outside the chat
// (a bot's request_takeover, the inbox "Open", the ◍ chip). Lane C's InfoSidebar listens.

export type InfoTab = 'tasks' | 'artifacts' | 'browser' | 'screen'

export const OPEN_INFO_TAB_EVENT = 'nisso:open-info-tab'

export interface OpenInfoTabDetail {
  /** InfoSidebar key of the conversation (the one `writeInfoOpen` uses). */
  sessionKey: string
  tab: InfoTab
}

/** A request no conversation took yet (it was asked for before the chat mounted): replayed to the next listener. */
let queued: { detail: OpenInfoTabDetail; at: number } | null = null
const QUEUE_MS = 10_000

export function openInfoTab(sessionKey: string, tab: InfoTab): void {
  queued = { detail: { sessionKey, tab }, at: Date.now() }
  window.dispatchEvent(new CustomEvent<OpenInfoTabDetail>(OPEN_INFO_TAB_EVENT, { detail: { sessionKey, tab } }))
}

/** The conversation the request names took it: it is not replayed again. */
export function takeOpenInfoTab(sessionKey: string): void {
  if (queued?.detail.sessionKey === sessionKey) queued = null
}

export function onOpenInfoTab(cb: (d: OpenInfoTabDetail) => void): () => void {
  const listener = (e: Event) => cb((e as CustomEvent<OpenInfoTabDetail>).detail)
  window.addEventListener(OPEN_INFO_TAB_EVENT, listener)
  if (queued && Date.now() - queued.at < QUEUE_MS) cb(queued.detail)
  return () => window.removeEventListener(OPEN_INFO_TAB_EVENT, listener)
}
