import { useEffect, useState } from 'react'
import type { EdgeState } from '../../shared/edge'

/** Which side the tab is on and what is open next to it; the main process decides both. */
export function useEdgeState(): EdgeState {
  const [state, setState] = useState<EdgeState>({ side: 'right', open: null })
  useEffect(() => {
    let live = true
    let pushed = false
    const off = window.nisso.onEdgeState((s) => {
      pushed = true
      if (live) setState(s)
    })
    void window.nisso
      .edgeState()
      .then((s) => live && !pushed && setState(s))
      .catch(() => {})
    return () => {
      live = false
      off()
    }
  }, [])
  return state
}
