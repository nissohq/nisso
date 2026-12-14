// The Info panel's live dots: blue = the bot is working in the browser (Watching), yellow = waiting for the owner,
// green = the owner drives, red = a permission is missing. Computed from the browser state, the work place, the
// computer-use status and the pending approvals; read-only, the tabs own the actual state.
import { useEffect, useMemo, useState } from 'react'
import type { ServerRequest } from '../../../shared/chat'
import type { ChatMessage } from '../model'
import type { BrowserState } from '../../../shared/browser'
import { placeToToolsets, type CuaStatus, type WorkPlace } from '../../../shared/screen'
import { onPlaceChanged } from './placeEvents'

export type LiveDot = 'watch' | 'waiting' | 'user' | 'perm' | null

const RANK: Record<Exclude<LiveDot, null>, number> = { perm: 4, waiting: 3, user: 2, watch: 1 }

export function browserDot(b: BrowserState | null): LiveDot {
  if (!b || !b.enabled) return null
  if (b.control !== 'bot') return 'user'
  if (b.takeover?.status === 'pending') return 'waiting'
  return b.tabs.length > 0 ? 'watch' : null
}

/** Whether a pending server request is a `computer_use` approval (the engine words it "computer_use `click`"). */
export function isComputerUseRequest(r: ServerRequest): boolean {
  if (r.method !== 'approval') return false
  try {
    return JSON.stringify(r.params ?? {}).includes('computer_use')
  } catch {
    return false
  }
}

/** A `computer_use` call is in flight: the newest message is still streaming and its latest tool call has no result yet. */
export function computerUseRunning(messages: ChatMessage[]): boolean {
  const last = messages[messages.length - 1]
  if (!last || last.role !== 'assistant' || last.status !== 'pending') return false
  const calls = last.parts.filter((p) => p.type === 'tool-call')
  const tail = calls[calls.length - 1]
  return !!tail && tail.type === 'tool-call' && tail.toolName === 'computer_use' && tail.result === undefined
}

export function screenDot(place: WorkPlace | null, status: CuaStatus | null, pending: ServerRequest[], working = false): LiveDot {
  if (place == null || !placeToToolsets(place).computer_use) return null
  if (pending.some(isComputerUseRequest)) return 'waiting'
  if (status && (!status.screenRecording || !status.accessibility)) return 'perm'
  return working ? 'watch' : null
}

/** The most urgent of the dots, for the Info button. */
export function strongest(...dots: LiveDot[]): LiveDot {
  return dots.reduce<LiveDot>((a, d) => (d && (!a || RANK[d] > RANK[a]) ? d : a), null)
}

export interface LiveDots {
  browser: LiveDot
  screen: LiveDot
  any: LiveDot
}

/** Subscribes to the bot's browser state and reads the work place and permissions; failures just mean "no dot". */
export function useLiveDots(profile: string, pending: ServerRequest[], messages: ChatMessage[] = []): LiveDots {
  const [browser, setBrowser] = useState<BrowserState | null>(null)
  const [place, setPlace] = useState<WorkPlace | null>(null)
  const [status, setStatus] = useState<CuaStatus | null>(null)
  useEffect(() => {
    let live = true
    const api = window.nisso
    setBrowser(null)
    setPlace(null)
    setStatus(null)
    const ask = <T,>(fn: (() => Promise<T>) | undefined, set: (v: T) => void) => {
      try {
        void fn?.().then((v) => live && set(v), () => {})
      } catch {
        /* the lane's main handler is not there */
      }
    }
    ask(api?.browserState ? () => api.browserState(profile) : undefined, setBrowser)
    const readPlace = () => ask(api?.screenGetPlace ? () => api.screenGetPlace(profile) : undefined, setPlace)
    const readStatus = () => ask(api?.screenStatus, setStatus)
    readPlace()
    readStatus()
    // back from System Settings: the permissions and the place may have changed
    const onFocus = () => {
      readPlace()
      readStatus()
    }
    window.addEventListener('focus', onFocus)
    const offB = api?.onBrowserChanged?.((s) => live && s.profile === profile && setBrowser(s))
    const offP = onPlaceChanged((p) => p === profile && readPlace())
    return () => {
      live = false
      offB?.()
      offP()
      window.removeEventListener('focus', onFocus)
    }
  }, [profile])
  return useMemo(() => {
    const b = browserDot(browser)
    const s = screenDot(place, status, pending, computerUseRunning(messages))
    return { browser: b, screen: s, any: strongest(b, s) }
  }, [browser, place, status, pending, messages])
}
