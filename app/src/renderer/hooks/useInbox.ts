import { useEffect, useState } from 'react'
import type { InboxItem } from '../../shared/inbox'

/** Live inbox plus whether it has arrived at least once (fetch or push). */
export function useInboxState(): { items: InboxItem[]; loaded: boolean } {
  const [state, setState] = useState<{ items: InboxItem[]; loaded: boolean }>({ items: [], loaded: false })
  useEffect(() => {
    const api = window.nisso
    let live = true
    let pushed = false
    const off = api.onInbox((i) => {
      pushed = true
      if (live) setState({ items: i, loaded: true })
    })
    // null: main could not start (fallback handlers), so the inbox is unknown, not empty.
    void api.inbox().then((i) => live && !pushed && i && setState({ items: i, loaded: true })).catch(() => {})
    return () => {
      live = false
      off()
    }
  }, [])
  return state
}

/** Live inbox: initial fetch plus `onInbox` pushes (a push always wins over the initial fetch). */
export function useInbox(): InboxItem[] {
  return useInboxState().items
}
