import { useEffect, useState } from 'react'
import type { UpdateState } from '../../shared/updates'

/** The app's self-update state (29), live: the first answer, then every push. Null until known (or without the API). */
export function useUpdateState(): [UpdateState | null, (s: UpdateState) => void] {
  const [state, setState] = useState<UpdateState | null>(null)
  useEffect(() => {
    let live = true
    const api = window.nisso
    const off = api?.onUpdateState?.((s) => live && setState(s)) ?? (() => {})
    Promise.resolve()
      .then(() => api?.updateState?.())
      // A push that arrived first wins.
      .then((s) => live && s && setState((cur) => cur ?? s))
      .catch(() => {})
    return () => {
      live = false
      off()
    }
  }, [])
  return [state, setState]
}

/** The sidebar pill and the banner's call to action: a newer version is known (downloaded or not). */
export const hasNewVersion = (s: UpdateState | null): boolean => s?.phase === 'ready' || s?.phase === 'available'
